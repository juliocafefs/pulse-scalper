// Pulse Scalper — an original 1-minute cbBTC scalping bot for the make.fun bars replay.
//
// Design, in one paragraph: a long-only bot built around a slow "anchor" position and a
// small, fast "scalp sleeve". The anchor takes the bot to a target weight of 88% of equity
// in $110 slices at the start of a run and then simply holds, so the bot keeps most of the
// market's drift instead of paying the ~26 bps round-trip cost over and over (the kit's own
// churn-heavy baselines bleed exactly that cost). The scalp sleeve exists because the race
// rewards activity: it runs at most two small lots at a time — a dip lot that buys a sharp
// 10-minute dip in a non-falling market and a pace lot that keeps the bot trading through
// quiet stretches — each with its own ATR-independent take-profit, stop-loss and time stop,
// sized at $100–$110 so a losing scalp costs cents while a winning one still counts.
//
// Indicators, all on closes of the single traded symbol and all float64 on + - * / and
// Math.sqrt alone, so two runs on the same bars give the same orders byte for byte:
// EMA 21 and EMA 55 (trend context), Wilder ATR over 14 bars (volatility gate), Wilder RSI
// over 7 bars (dip confirmation), and plain 3- and 10-bar momentum. No wall clock, no
// files, no network: every decision reads only the bars and fills the harness sends.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

/** Slippage cap on every order: 1.5% past the close the order was decided on. */
const MAX_SLIPPAGE_BPS = 150;

/** Anchor: target share of equity held in the asset, and the slice bought per bar. */
const ANCHOR_TARGET = 0.88;
const ANCHOR_SLICE_USD = 110;
/** Cash kept free for the scalp sleeve once the anchor exists. */
const ANCHOR_RESERVE_USD = 110;

/** Dip lot: buy a hard 10-minute dip that is not part of a falling market. */
const DIP_SIZE_USD = 110;
const DIP_MOM10_BPS = -24;
const DIP_RSI_MAX = 35;
const DIP_ATR_MIN_BPS = 1.5;
const DIP_TREND_TOL_BPS = 30;
const DIP_TP_BPS = 30;
const DIP_SL_BPS = 20;
const DIP_MAX_HOLD = 34;
const DIP_COOLDOWN = 10;

/** Pace lot: the trade-pace safeguard for quiet stretches. Sized at $110 like the dip lot:
 * a partial sell whose value is under the $100 minimum notional is refused by the replay,
 * and a $100 lot is worth a hair under $100 the moment its buy fee lands. */
const PACE_SIZE_USD = 110;
const PACE_IDLE_EARLY = 12;
const PACE_IDLE_LATE = 44;
const PACE_EARLY_BARS = 300;
const PACE_ATR_MIN_BPS = 0.8;
const PACE_TP_BPS = 18;
const PACE_SL_BPS = 13;
const PACE_MAX_HOLD = 12;
const PACE_COOLDOWN = 2;

type LotTag = 'a' | 'd' | 'f';

interface Lot {
  id: string;
  tag: LotTag;
  qty: bigint;
  /** Quote units actually spent on the buy fill, fees included. */
  cost: bigint;
  /** Scored-bar index of the fill. */
  entryBar: number;
}

interface Series {
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  atr: number | null;
  gain: number | null;
  loss: number | null;
  prevClose: number | null;
}

const EMA_FAST = 21;
const EMA_SLOW = 55;
const ATR_BARS = 14;
const RSI_BARS = 7;

const series = new Map<string, Series>();
const lots = new Map<string, Lot>();
/** Sell client id -> the lot it closes. Client ids are single-use in this protocol, so a
 * retried exit gets a fresh id every bar and is matched back to its lot through this map. */
const pendingSells = new Map<string, string>();
let lotCounter = 0;
let lastFillBar = -1_000_000;
let scalpCoolUntil = -1_000_000;

function pushBar(s: Series, bar: Bar): void {
  const c = Number(bar.c);
  s.closes.push(c);
  if (s.closes.length > 64) s.closes.shift();
  const kF = 2 / (EMA_FAST + 1);
  const kS = 2 / (EMA_SLOW + 1);
  s.emaFast = s.emaFast === null ? c : c * kF + s.emaFast * (1 - kF);
  s.emaSlow = s.emaSlow === null ? c : c * kS + s.emaSlow * (1 - kS);
  const h = Number(bar.h);
  const l = Number(bar.l);
  const tr = s.prevClose === null ? h - l : Math.max(h - l, Math.abs(h - s.prevClose), Math.abs(l - s.prevClose));
  s.atr = s.atr === null ? tr : (s.atr * (ATR_BARS - 1) + tr) / ATR_BARS;
  if (s.prevClose !== null) {
    const change = c - s.prevClose;
    const up = change > 0 ? change : 0;
    const down = change < 0 ? -change : 0;
    if (s.gain === null || s.loss === null) {
      s.gain = up;
      s.loss = down;
    } else {
      s.gain = (s.gain * (RSI_BARS - 1) + up) / RSI_BARS;
      s.loss = (s.loss * (RSI_BARS - 1) + down) / RSI_BARS;
    }
  }
  s.prevClose = c;
}

function rsiOf(s: Series): number {
  if (s.gain === null || s.loss === null) return 50;
  const moved = s.gain + s.loss;
  return moved === 0 ? 50 : (100 * s.gain) / moved;
}

/** Return of a held lot at the latest close, in bps of its cost. */
function lotReturnBps(state: BarsState, lot: Lot): number {
  if (lot.cost === 0n) return 0;
  const value = state.value(lotSymbol, lot.qty);
  return (Number(value) / Number(lot.cost) - 1) * 10_000;
}

let lotSymbol = '';

await runBars({
  onBatch(state, batch) {
    const si = state.seq - state.warmupBars;
    // Fold this batch's fills into the lot ledger first: a buy fill opens its lot, a sell
    // fill closes the lot its client id names. Rejected orders simply never appear here.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      lastFillBar = si;
      if (fill.side === 'buy') {
        const tag = fill.client_id[0] as LotTag;
        if (tag === 'a' || tag === 'd' || tag === 'f') {
          lots.set(fill.client_id, { id: fill.client_id, tag, qty: BigInt(fill.qty), cost: BigInt(fill.notional_quote_units), entryBar: si });
          lotSymbol = fill.symbol;
        }
      } else {
        const lotId = pendingSells.get(fill.client_id);
        if (lotId !== undefined) lots.delete(lotId);
        pendingSells.delete(fill.client_id);
      }
    }
    for (const bar of batch.bars) {
      let s = series.get(bar.symbol);
      if (s === undefined) series.set(bar.symbol, (s = { closes: [], emaFast: null, emaSlow: null, atr: null, gain: null, loss: null, prevClose: null }));
      pushBar(s, bar);
    }
    if (state.warmingUp) return [];
    const fresh = new Set(batch.bars.map((b) => b.symbol));
    const { caps, fees } = state.hello;
    const quoteScale = 10n ** BigInt(state.hello.capital.quote_scale);
    const minBuy = (() => {
      const raceMin = 100n * quoteScale;
      const feeMin = BigInt(fees.min_notional_quote_units);
      return raceMin > feeMin ? raceMin : feeMin;
    })();

    const orders: (BuyInput | SellInput)[] = [];
    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      if (s === undefined || !fresh.has(symbol)) continue;
      lotSymbol = symbol;
      const close = s.prevClose;
      if (close === null || s.emaFast === null || s.emaSlow === null || s.atr === null) continue;
      const atrBps = (s.atr / close) * 10_000;
      const rsi = rsiOf(s);
      const n = s.closes.length;
      const mom10 = n > 10 ? (close / s.closes[n - 11]! - 1) * 10_000 : 0;
      const mom3 = n > 3 ? (close / s.closes[n - 4]! - 1) * 10_000 : 0;

      const mine = [...lots.values()];
      const anchor = mine.filter((x) => x.tag === 'a');
      const anchorQty = anchor.reduce((a, x) => a + x.qty, 0n);
      const anchorValue = anchorQty === 0n ? 0 : Number(state.value(symbol, anchorQty));
      const equity = Number(state.equity);
      const anchorWeight = equity > 0 ? anchorValue / equity : 0;

      // Exits first: every scalp lot is judged on its own take-profit, stop-loss and age.
      let exited: LotTag | null = null;
      for (const lot of mine) {
        if (lot.tag === 'a') continue;
        const ret = lotReturnBps(state, lot);
        const held = si - lot.entryBar;
        const tp = lot.tag === 'd' ? DIP_TP_BPS : PACE_TP_BPS;
        const sl = lot.tag === 'd' ? DIP_SL_BPS : PACE_SL_BPS;
        const maxHold = lot.tag === 'd' ? DIP_MAX_HOLD : PACE_MAX_HOLD;
        if (ret >= tp || ret <= -sl || held >= maxHold) {
          // A partial sell worth less than the minimum notional is refused: hold such a
          // lot instead of asking (it then rides with the anchor to the final flatten).
          const posNow = state.positions.get(symbol);
          const isWholePosition = posNow !== undefined && lot.qty >= BigInt(posNow.qty);
          if (!isWholePosition && state.value(symbol, lot.qty) < minBuy) continue;
          const sellId = `x${lot.id}n${++lotCounter}`;
          pendingSells.set(sellId, lot.id);
          orders.push({ side: 'sell', symbol, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: sellId });
          exited = lot.tag;
        }
      }
      if (orders.length > 0) {
        // A scalp exit sets the cooldown for its own kind.
        scalpCoolUntil = si + (exited === 'f' ? PACE_COOLDOWN : DIP_COOLDOWN);
        return orders.slice(0, caps.max_orders_per_bar);
      }

      // Anchor build-up: slices toward the target weight, keeping the reserve free.
      let cash = state.cash;
      if (anchorWeight < ANCHOR_TARGET - 0.02) {
        const reserve = anchorQty > 0n ? BigInt(ANCHOR_RESERVE_USD) * quoteScale : 0n;
        const room = state.weightRoom(symbol);
        let want = BigInt(Math.floor((ANCHOR_TARGET - anchorWeight) * equity)) ;
        const slice = BigInt(ANCHOR_SLICE_USD) * quoteScale;
        if (want > slice) want = slice;
        if (want > room) want = room;
        const spendable = cash > reserve ? cash - reserve : 0n;
        if (want > spendable) want = spendable;
        if (want >= minBuy) {
          const id = `a${++lotCounter}`;
          orders.push({ side: 'buy', symbol, notional_quote_units: want, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          cash -= want;
        }
      }

      // Scalp entries, only when no exit fired and the cooldown has passed.
      if (si >= scalpCoolUntil && cash >= minBuy) {
        const hasDip = mine.some((x) => x.tag === 'd');
        const hasPace = mine.some((x) => x.tag === 'f');
        const aboveTrend = close >= s.emaSlow * (1 - DIP_TREND_TOL_BPS / 10_000);
        let tag: LotTag | null = null;
        let size = 0n;
        if (!hasDip && aboveTrend && atrBps >= DIP_ATR_MIN_BPS && mom10 <= DIP_MOM10_BPS && rsi <= DIP_RSI_MAX) {
          tag = 'd';
          size = BigInt(DIP_SIZE_USD) * quoteScale;
        } else if (!hasPace) {
          const idleNeed = si < PACE_EARLY_BARS ? PACE_IDLE_EARLY : PACE_IDLE_LATE;
          const idleFor = si - lastFillBar;
          if (idleFor >= idleNeed && atrBps >= PACE_ATR_MIN_BPS && mom3 > -3 && (close < s.emaFast || idleFor >= 2 * idleNeed)) {
            tag = 'f';
            size = BigInt(PACE_SIZE_USD) * quoteScale;
          }
        }
        if (tag !== null) {
          if (size > cash) size = cash;
          if (size >= minBuy && orders.length < caps.max_orders_per_bar) {
            orders.push({ side: 'buy', symbol, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `${tag}${++lotCounter}` });
          }
        }
      }
    }
    return orders.slice(0, caps.max_orders_per_bar);
  },
});
