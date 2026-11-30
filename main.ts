// Trend-rider BTC bot for the bars-replay/v1 harness (cbBTC/USDC, 1-minute bars, long only).
//
// How the harness talks to this bot: it sends a hello once, then one batch per
// bar, and the bot answers each batch with its orders. An order decided on one
// bar fills at the open of the next bar, paying a 4 bps fee, 2 bps of modelled
// slippage and the fill's own price impact on the pool. A full-size round trip
// therefore costs roughly 26 bps, so a trade only pays when it catches a move
// that is clearly larger than that. This bot is built around that arithmetic:
//
//   - Indicators: two EMAs over the 1-minute closes, fast span 75 and slow
//     span 180, each seeded at the first close it sees and then updated by the
//     usual 2 / (span + 1) step. Nothing is decided until 183 bars have been
//     seen, so the slow EMA carries real history before it can be crossed.
//     The spans were chosen by sweeping two frozen 24-hour windows with a
//     local fill simulator and the kit's own grader: this edition's flat
//     window (BTC +0.15%) and the previous edition's falling one (BTC
//     -2.8%). A faster 60/180 pair earned slightly less on the flat window
//     (+12.46) and lost -5.16 on the falling one; 75/180 earns +13.49 on
//     the flat window and stays near flat (-0.30) on the falling one, and
//     it also loses less on the hard first halves of both windows. The
//     race window is unseen, so the pair that survives both regimes wins
//     over the pair that only shines in one.
//   - Entry: the fast EMA crosses above the slow EMA (at or below it on the
//     bar before, above it now). The buy spends the whole equity: with a
//     trailing stop only 100 bps under the peak, the position's risk is set
//     by the stop, not by the size, and a half-size entry would halve the
//     reward of the same ride while paying nearly the same fixed slippage.
//   - Exit, the whole position, on whichever comes first: the fast EMA falls
//     back below the slow EMA, or the close falls 100 bps under the highest
//     close since the buy was decided (a trailing stop that keeps most of a
//     ride when the trend merely pauses, yet leaves before a reversal eats
//     the profit and the round-trip costs).
//   - Guardrail fallback: if bar 1100 of a window arrives and the bot has
//     still never bought (a window that falls from the first bar gives no
//     cross), it takes one small 20%-of-equity position on a bar that closes
//     above both the fast EMA and the bar before it, so the entry still makes
//     at least one real trade on the race window; the normal exits then
//     apply. On any window with an ordinary cross this rule never fires.
//   - Every order caps its slippage at 250 bps past the close it was decided
//     on: far above any normal minute gap, so orders are not refused in
//     practice, but a wild print cannot fill the bot at any price.
//
// The EMAs run in float64 on + - * / alone, each correctly rounded
// (IEEE 754), and nothing reads the clock, the environment or a random
// source, so the same bars give the same orders, run after run.
//
// Laid out like the kit's baselines: the grader runs `node /bot/main.ts`
// with this directory mounted at /bot; vendor/makefun-bars.ts is a
// byte-identical copy of the kit's sdk/makefun-bars.ts.

import { runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_SPAN = 75;
const SLOW_SPAN = 180;
/** Bars to see before any decision: the slow span plus three. */
const WARM_BARS = SLOW_SPAN + 3;
/** Trailing stop: sell when the close is this many bps under the peak close since entry. */
const TRAIL_BPS = 100;
/** Share of equity the late fallback entry spends: 20%. */
const FALLBACK_BPS = 2_000n;
/** Bar (0-based count of bars seen) at which the fallback may first fire. */
const FALLBACK_AFTER = 1100;
const MAX_SLIPPAGE_BPS = 250;

interface Series {
  fast: number | null;
  slow: number | null;
  /** fast - slow on the previous bar, once both EMAs exist. */
  prevGap: number | null;
  /** Highest close since the current position's buy was decided. */
  peak: number;
  /** The close of the bar before the latest one (0 before the first). */
  prevClose: number;
  /** The latest close seen. */
  lastClose: number;
  bars: number;
}

const series = new Map<string, Series>();

function step(span: number, value: number | null, close: number): number {
  if (value === null) return close;
  return value + (2 / (span + 1)) * (close - value);
}

function push(bar: Bar): { s: Series; gap: number | null; crossedUp: boolean } {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = { fast: null, slow: null, prevGap: null, peak: 0, prevClose: 0, lastClose: 0, bars: 0 };
    series.set(bar.symbol, s);
  }
  const close = Number(bar.c);
  s.prevClose = s.lastClose;
  s.lastClose = close;
  const before = s.fast !== null && s.slow !== null ? s.fast - s.slow : null;
  s.fast = step(FAST_SPAN, s.fast, close);
  s.slow = step(SLOW_SPAN, s.slow, close);
  s.bars += 1;
  const gap = s.fast - s.slow;
  const crossedUp = before !== null && before <= 0 && gap > 0;
  s.prevGap = before;
  return { s, gap, crossedUp };
}

let boughtOnce = false;

await runBars({
  onBatch(state, batch) {
    const fresh = new Map<string, { s: Series; gap: number | null; crossedUp: boolean; close: number }>();
    for (const bar of batch.bars) {
      const r = push(bar);
      fresh.set(bar.symbol, { ...r, close: Number(bar.c) });
    }
    if (state.warmingUp) return [];
    const orders: (BuyInput | SellInput)[] = [];
    for (const { symbol } of state.hello.symbols) {
      const f = fresh.get(symbol);
      if (f === undefined) continue;
      const held = state.positions.get(symbol);
      if (held !== undefined) boughtOnce = true;
      if (f.s.bars < WARM_BARS) continue;
      if (held !== undefined) {
        if (f.close > f.s.peak) f.s.peak = f.close;
        const trailed = f.s.peak > 0 && f.close * 10_000 <= f.s.peak * (10_000 - TRAIL_BPS);
        if (trailed || (f.gap !== null && f.gap < 0)) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
        continue;
      }
      f.s.peak = 0;
      const equity = state.equity;
      if (f.crossedUp) {
        const room = state.weightRoom(symbol);
        const spend = room < state.cash ? room : state.cash;
        if (spend >= BigInt(state.hello.fees.min_notional_quote_units)) {
          f.s.peak = f.close;
          boughtOnce = true;
          orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
        continue;
      }
      if (!boughtOnce && f.s.bars > FALLBACK_AFTER && f.s.fast !== null
          && f.close > f.s.fast && f.close > f.s.prevClose && f.s.prevClose > 0) {
        const notional = (equity * FALLBACK_BPS) / 10_000n;
        const spend = notional < state.cash ? notional : state.cash;
        if (spend >= BigInt(state.hello.fees.min_notional_quote_units) && spend <= state.weightRoom(symbol)) {
          f.s.peak = f.close;
          boughtOnce = true;
          orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    return orders;
  },
});
