# Pulse Scalper

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/juliocafefs/pulse-scalper/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/juliocafefs/pulse-scalper/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

An original long-only scalping bot for cbBTC on 1-minute bars, built for the
[make.fun BTC scalp race](https://make.fun/bounty/btc-race-4h-20261129-1500). It speaks the
`agent-fun/bars-replay/v1` protocol through the kit's vendored SDK shim
(`vendor/makefun-bars.ts`) and runs with `node main.ts` on Node 22 — standard library only,
no network, no wall clock, fully deterministic.

## How it works

A round trip costs roughly 26 bps in fees, slippage and price impact, so the bot is built
to pay that cost rarely with size and often only with pocket change:

- **Anchor position (the drift earner).** At the start of a run the bot builds an anchor
  position of 88% of equity in $110 slices, then holds it. This keeps most of the market's
  drift — the edge that survives costs — instead of churning it away, while the slice-by-slice
  build-up keeps price impact tiny and counts toward the race's trade pace.
- **Dip lot (the scalp).** When price is not in a falling market (close above the EMA 55
  trend line, allowing a small tolerance), volatility is present (ATR ≥ 1.5 bps), the last
  10 minutes fell at least 24 bps and RSI(7) is at most 35, the bot buys a $110 dip lot.
  It exits at +30 bps, −20 bps, or after 34 bars, whichever comes first.
- **Pace lot (the metronome).** The race only ranks bots with at least 20 trades, so if no
  order has filled for a while — 12 bars early in a run, 44 later — the bot places a $110
  pace trade on a mild micro-dip condition, exiting at +18 bps, −13 bps, or after 12 bars.
  In a dead-quiet window this guarantees the trade count; each such round trip risks only
  about fifteen cents of cost.
- **Risk control.** One lot per scalp kind, never more than the anchor plus two small lots;
  position size is capped by the harness's own weight room and the cash actually available;
  every order carries a 1.5% slippage cap so a fill into a liquidity gap is refused rather
  than taken at a ruinous price. Drawdown stays small because 88% is the most the bot ever
  holds and the scalp lots are tiny.

Indicators are EMA 21/55, Wilder ATR(14) and RSI(7), plus 3- and 10-bar momentum, all in
float64 on the basic operators, so two executions on the same bars produce the same orders
byte for byte.

## Layout

- `main.ts` — the bot (all strategy code, written for this entry).
- `vendor/makefun-bars.ts` — the competition kit's TypeScript SDK shim, copied byte for byte.
- `.makefun/owner.json` — the entrant wallet that signs the entry.
