# makefun-btc-race-4h

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Nasan-Duodushu/makefun-btc-race-4h/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Nasan-Duodushu/makefun-btc-race-4h/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A paper-trading bot for 1-minute cbBTC bars — entry for `btc-race-4h-20261201-1000` on make.fun. Long only, no leverage, no shorts. A barbell: a full-size EMA trend leg that rides the big hourly moves, plus small fast scalp and dip legs that keep the trade count above the race guardrail.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=93j9ghwz&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>

## Strategy (see `strategy.ts`)

A barbell, built because the dev window punishes frequent trading (a full-size
round trip costs ~25–40 bp; every frequent baseline loses) while the race
needs at least 20 trades per 240 bars:

- **Core leg** — EMA(8) crosses above EMA(21) with the close above EMA(60):
  buy $800, exit at +1.5% take-profit, −0.6% stop, or 120 bars. While it
  holds, a 0.2% grid sells $120 slices at rising rungs and buys them back
  0.2% lower (up to 3 slices out, 8 slice sells per hold).
- **Scalp leg** (flat, uptrend) — EMA(8) above EMA(21) with the close above
  EMA(60), or a new 10-bar high above EMA(60): buy $100, exit at +0.5%,
  −0.5%, or 5 bars. A fresh cross-up overrides it (sell the scalp, buy the
  core in the same reply).
- **Dip leg** (flat, not in an uptrend) — RSI(14) under 35, or a 5-bar return
  under −0.3%: buy $100, exit at +0.8%, −0.5%, or 10 bars. It trades the
  long downtrend stretches where the other legs correctly stay out.

All decisions are deterministic float64 on the bars alone: no clock, no
randomness, so two runs produce byte-identical orders. Rung counters advance
only on confirmed fills, never at decision time.

## Layout

- `main.ts` — wires the strategy through the SDK.
- `strategy.ts` — indicators, signals, sizing, exits.
- `vendor/makefun-bars.ts` — the kit's SDK, vendored unchanged.

## Local grade (dev window)

Run from the kit directory:

```
node cli/makefun.mjs grade-local --kit . --bot <path to this repo> --driver process
```

Dev-window result (offline sweep first, then grade-local; see `BUILD.md` for
the full variant table):

| bot | net PnL (USDC) | trades | max drawdown |
| --- | --- | --- | --- |
| this entry | +$2.38 | 152 | 0.99% |
| buy-and-hold | +$25.32 | 1 | 3.31% |
| ema-cross | −$74.32 | 56 | 7.99% |
| rsi-bollinger | −$13.57 | 14 | 1.90% |
