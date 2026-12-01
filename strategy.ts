// btc-race-4h: a barbell scalp bot for 1-minute cbBTC bars (agent-fun/bars-replay/v1).
//
// Written in-session for btc-race-4h-20261201-1000. The dev window is choppy:
// 1-minute returns have a ~7.5 bp standard deviation, a full-size round trip
// costs ~25-40 bp in fees, slippage and pool impact, and every frequent
// trend-following baseline loses money on it. The edge that survives is rare
// and slow — EMA(8)/EMA(21) cross-ups inside an EMA(60) uptrend, held for the
// big hourly moves — while the race guardrail needs at least 20 trades per
// 240 bars. So the bot is a barbell: one slow, full-size trend leg that makes
// the money, plus small, fast legs that keep the trade count up while it
// holds, all sharing the single position slot:
//
//   Core leg — EMA(8) crosses above EMA(21) with the close above EMA(60):
//     buy $800, exit at +1.5% take-profit, -0.6% stop, or 120 bars. While it
//     holds, a 0.2% grid sells $120 slices at rising rungs (+0.2%, +0.4%,
//     +0.6% over cost) and buys them back 0.2% lower, up to 3 slices out and
//     8 slice sells per hold — profit-taking that also trades during the
//     long holds when the small legs cannot enter.
//   Scalp leg (flat, uptrend) — EMA(8) above EMA(21) with the close above
//     EMA(60), or a new 10-bar high above EMA(60): buy $100, exit at +0.5%,
//     -0.5%, or 5 bars. Fast recycling; a fresh cross-up overrides it
//     (sell the scalp and buy the core in the same reply).
//   Dip leg (flat, not in an uptrend) — RSI(14) under 35, or a 5-bar return
//     under -0.3%: buy $100, exit at +0.8%, -0.5%, or 10 bars. It is the
//     only leg that trades the long downtrend stretches, where the other two
//     correctly stay out.
//
// All decisions are deterministic float64 on the bars alone (no clock, no
// randomness, no environment): two runs over the same bars produce
// byte-identical orders. Slices are sized $120 and rung counters advance only
// on confirmed fills from the batch, never at decision time — a slice whose
// quantity truncates below the $100 minimum notional is dropped by the
// replay, so the bot never counts a trade it did not make. Orders cap their
// slippage at 100 bps past the close they were decided on.

import { type Bar, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;

/** Core leg: full-size trend ride. */
const CORE_SIZE_USD = 800;
const CORE_TP = 0.015;
const CORE_SL = 0.006;
const CORE_HOLD_BARS = 120;
/** Grid on the core position: rungs of 0.2% over cost, $120 slices. */
const GRID_STEP = 0.002;
const GRID_DIP = 0.002;
const SLICE_USD = 120;
const GRID_MAX_ARMS = 3;
const GRID_MAX_CYCLES = 8;
/** Keep at least $250 of the core position after a slice sell. */
const GRID_MIN_REMAIN_USD = 250;
/** Never rebuy a slice once the position is worth this much. */
const GRID_MAX_VALUE_USD = 950;

/** Scalp leg: $100, fast cycle. */
const SCALP_SIZE_USD = 100;
const SCALP_TP = 0.005;
const SCALP_SL = 0.005;
const SCALP_HOLD_BARS = 5;
/** Dip leg: $100, washed-out RSI or a sharp 5-bar drop. */
const DIP_SIZE_USD = 100;
const DIP_RSI_BELOW = 35;
const DIP_DROP = -0.003;
const DIP_TP = 0.008;
const DIP_SL = 0.005;
const DIP_HOLD_BARS = 10;

const MICRO = 1_000_000n; // micro-USDC per USDC
const MIN_NOTIONAL = 100n * MICRO;

/** One EMA: the closes it has seen until it starts, then its value. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

interface Series {
  fast: Ema;
  slow: Ema;
  trend: Ema;
  /** fast - slow after the previous bar, once both are set. */
  gap: number | null;
  /** fast - slow after this bar. */
  now: number | null;
  /** RSI(14), Wilder's: null until 14 changes have been seen. */
  rsi: number | null;
  first: number[];
  gain: number | null;
  loss: number | null;
  lastClose: number | null;
  /** Every close seen, oldest first (for the 5-bar return). */
  closes: number[];
  /** Every high seen, oldest first (for the 10-bar high). */
  highs: number[];
}

function newSeries(): Series {
  return {
    fast: { span: 8, warm: [], value: null },
    slow: { span: 21, warm: [], value: null },
    trend: { span: 60, warm: [], value: null },
    gap: null,
    now: null,
    rsi: null,
    first: [],
    gain: null,
    loss: null,
    lastClose: null,
    closes: [],
    highs: [],
  };
}

/** Fold a bar into its indicators. The high window is read before this bar is appended, so a 10-bar high is measured against the previous 10 bars. */
function push(s: Series, bar: Bar): void {
  const c = Number(bar.c);
  stepEma(s.fast, c);
  stepEma(s.slow, c);
  stepEma(s.trend, c);
  s.gap = s.now;
  s.now = s.fast.value !== null && s.slow.value !== null ? s.fast.value - s.slow.value : null;

  // RSI(14), Wilder's smoothing.
  if (s.lastClose !== null) {
    const change = c - s.lastClose;
    if (s.gain === null || s.loss === null) {
      s.first.push(change);
      if (s.first.length === 14) {
        s.gain = s.first.reduce((a, x) => a + (x > 0 ? x : 0), 0) / 14;
        s.loss = s.first.reduce((a, x) => a + (x < 0 ? -x : 0), 0) / 14;
      }
    } else {
      s.gain = (s.gain * 13 + (change > 0 ? change : 0)) / 14;
      s.loss = (s.loss * 13 + (change < 0 ? -change : 0)) / 14;
    }
  }
  s.rsi = s.gain !== null && s.loss !== null ? (s.gain + s.loss === 0 ? 50 : (100 * s.gain) / (s.gain + s.loss)) : null;
  s.lastClose = c;
  s.closes.push(c);
  s.highs.push(Number(bar.h));
}

/** The highest high of the `n` bars before the latest one (the current bar excluded). */
function maxPrevHigh(s: Series, n: number): number | null {
  if (s.highs.length < n + 1) return null;
  let m = -Infinity;
  for (let j = s.highs.length - n - 1; j < s.highs.length - 1; j++) {
    const h = s.highs[j]!;
    if (h > m) m = h;
  }
  return m;
}

function fiveBarReturn(s: Series): number | null {
  if (s.closes.length < 6) return null;
  const then = s.closes[s.closes.length - 6]!;
  return then === 0 ? null : s.closes[s.closes.length - 1]! / then - 1;
}

type Mode = 'flat' | 'core' | 'scalp' | 'dip';

export function createStrategy() {
  const series = newSeries();
  let mode: Mode = 'flat';
  /** Slices of the core position currently sold (0..GRID_MAX_ARMS). */
  let arms = 0;
  /** Slice sells confirmed so far in this core hold. */
  let cycles = 0;
  /** A slice sell / rebuy decided on the previous bar, awaiting its fill. */
  let pendingSlice = false;
  let pendingAdd = false;
  /** Batch seq of the fill bar of the current position's opening buy (set at decision to seq + 1; a rejected buy leaves no position and the flat reset clears it). */
  let entrySeq = -1;

  function buySize(state: BarsState, usd: number): bigint {
    const want = BigInt(Math.round(usd * 1_000_000));
    let size = want;
    const room = state.weightRoom(SYMBOL);
    if (size > room) size = room;
    if (size > state.cash) size = state.cash;
    return size;
  }

  /** The quantity worth `usd` at the latest close (truncated, so slightly under). */
  function qtyForUsd(state: BarsState, usd: number): bigint {
    const close = state.close(SYMBOL);
    if (close === null || close === 0n) return 0n;
    return (BigInt(Math.round(usd * 1_000_000)) * 10_000_000n) / close;
  }

  return {
    onBatch(state: BarsState, batch: Batch): OrderInput[] {
      // Confirm the previous bar's slice orders from this batch's fills
      // (fills arrive even on a batch with no bar for the symbol).
      for (const f of batch.fills) {
        if (f.symbol !== SYMBOL) continue;
        if (f.status !== 'filled') {
          pendingSlice = false;
          pendingAdd = false;
          continue;
        }
        if (f.side === 'sell' && pendingSlice) {
          arms++;
          cycles++;
          pendingSlice = false;
        }
        if (f.side === 'buy' && pendingAdd) {
          arms--;
          pendingAdd = false;
        }
      }
      const bar = batch.bars.find((b) => b.symbol === SYMBOL);
      if (bar === undefined) return [];
      push(series, bar);

      const held = state.positions.get(SYMBOL);
      if (held === undefined) {
        mode = 'flat';
        arms = 0;
        cycles = 0;
        pendingSlice = false;
        pendingAdd = false;
        entrySeq = -1;
      }
      if (state.warmingUp) return [];

      const close = Number(bar.c);
      const crossUp =
        series.gap !== null && series.now !== null && series.gap <= 0 && series.now > 0 &&
        series.trend.value !== null && close > series.trend.value;

      // Core entry has priority, even mid-scalp: sell the small leg and buy the core.
      // A buy decided now fills on the next batch, so the hold timer starts at seq + 1;
      // a rejected buy leaves no position and the flat reset above clears this.
      if (crossUp && mode !== 'core') {
        const amt = buySize(state, CORE_SIZE_USD);
        if (amt >= MIN_NOTIONAL) {
          mode = 'core';
          entrySeq = state.seq + 1;
          if (held !== undefined) {
            return [
              { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS },
              { side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS },
            ];
          }
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }

      if (held !== undefined) {
        const value = Number(state.value(SYMBOL, held.qty)) / 1e6;
        const cost = Number(held.cost) / 1e6;
        if (mode === 'core') {
          if (value >= cost * (1 + CORE_TP) || value <= cost * (1 - CORE_SL) || state.seq - entrySeq >= CORE_HOLD_BARS) {
            return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
          }
          // Grid: sell a slice at the next rung up, buy one back on a dip.
          if (arms < GRID_MAX_ARMS && cycles < GRID_MAX_CYCLES && value >= cost * (1 + GRID_STEP * (arms + 1)) && value > SLICE_USD + GRID_MIN_REMAIN_USD) {
            const qty = qtyForUsd(state, SLICE_USD);
            if (qty > 0n && qty < held.qty && state.value(SYMBOL, qty) >= MIN_NOTIONAL) {
              pendingSlice = true;
              return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
            }
          }
          if (arms > 0 && value <= cost * (1 + GRID_STEP * arms - GRID_DIP) && state.cash >= BigInt(SLICE_USD) * MICRO && value < GRID_MAX_VALUE_USD) {
            const amt = buySize(state, SLICE_USD);
            if (amt >= MIN_NOTIONAL) {
              pendingAdd = true;
              return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS }];
            }
          }
          return [];
        }
        // Scalp / dip leg exit.
        const tp = mode === 'dip' ? DIP_TP : SCALP_TP;
        const sl = mode === 'dip' ? DIP_SL : SCALP_SL;
        const hold = mode === 'dip' ? DIP_HOLD_BARS : SCALP_HOLD_BARS;
        if (value >= cost * (1 + tp) || value <= cost * (1 - sl) || state.seq - entrySeq >= hold) {
          return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
        return [];
      }

      // Flat: scalp first (uptrend), then dip (washed out).
      const uptrend =
        series.now !== null && series.now > 0 && series.trend.value !== null && close > series.trend.value;
      const prevHigh = maxPrevHigh(series, 10);
      if (uptrend || (prevHigh !== null && close > prevHigh && series.trend.value !== null && close > series.trend.value)) {
        const amt = buySize(state, SCALP_SIZE_USD);
        if (amt >= MIN_NOTIONAL) {
          mode = 'scalp';
          entrySeq = state.seq + 1;
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
      const drop = fiveBarReturn(series);
      if ((series.rsi !== null && series.rsi < DIP_RSI_BELOW) || (drop !== null && drop < DIP_DROP)) {
        const amt = buySize(state, DIP_SIZE_USD);
        if (amt >= MIN_NOTIONAL) {
          mode = 'dip';
          entrySeq = state.seq + 1;
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
      return [];
    },
  };
}
