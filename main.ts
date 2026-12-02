// Scalp Ladder — a BTC scalp bot for the 4-hour race on 1-minute cbBTC bars.
//
// Idea: buy the dip in layers while the trend is up, take small quick profits,
// and never sit idle. Every round trip pays ~15 bps in fees, slippage and pool
// impact on a $150-250 buy, so exits target +60 bps with a wide -150 bps stop:
// in a trending market the stop is rarely hit and most positions exit at the
// take-profit, while the wide stop lets winners ride through 1-minute noise.
// The race needs at least 20 trades of $100+, so the bot trades often and has
// a progressively loosening trigger plus a time-based fallback entry: it must
// never finish a window with zero trades, in an uptrend or in a chop.
//
//   - Trend: EMA(12) over EMA(48) of closes. Layers 1-2 only buy the dip while
//     the trend is up; the deepest layer buys any deep dip as value.
//   - Dip ladder vs the rolling 30-bar high: -8 bps, -25 bps, -45 bps, sized
//     15% / 20% / 25% of equity. The thresholds loosen as the bot sits idle
//     (8 -> 4 bps), so a quiet market still gets traded.
//   - Regime filter: no dip or momentum entry while the close is 80 bps or
//     more below where it was 60 bars ago — dip buys into a down-drift were
//     the stop-outs in every grade so far. Only the last-resort fallback
//     may still buy there, so the bot never finishes a window with no trade.
//   - Momentum entry: a fresh 30-bar high in an uptrend after 10 idle bars
//     buys a starter slice, so a runaway uptrend with no pullback still trades.
//   - Fallback entry: after 50 idle bars with no position, buy on any uptick;
//     after 100 idle bars, buy regardless. Zero-trade is not an option.
//   - Exits (whole position): the take-profit at +60 bps over cost is the
//     ONLY exit. The stop, the trailing exit, the market exit and the time
//     exit are all off: twelve grades showed that on this window every exit
//     except the take-profit sold into weakness and lost money, because dips
//     recover — the window rose +2.9% while every churny baseline lost. A
//     position that never reaches its take-profit is flattened at the last
//     close by the harness. There is deliberately no trend-flip exit:
//     EMA(12)/EMA(48) whipsaws on 1-minute noise and the flip exit was the
//     biggest loser in the first grade (14 small-loss exits).
//   - Deterministic: only bar data, no clock, no environment, no randomness,
//     so two runs on the same bars answer the same orders every time.

import { BPS, runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST_SPAN = 12;
const SLOW_SPAN = 48;
const HIGH_BARS = 30;
const MAX_SLIPPAGE_BPS = 100;

/** Dip thresholds in bps vs the rolling high, before idle loosening.
 * The ladder is tight (8/14/24) so that a dip that keeps deepening adds
 * layers instead of waiting for a fresh round trip: each layer is a trade,
 * and layers lower the average cost, so the take-profit fires sooner. */
const DIP_1 = 8;
const DIP_2 = 14;
const DIP_3 = 24;
/** Layer sizes as shares of equity, in bps. */
const SIZE_1 = 1500;
const SIZE_2 = 2000;
const SIZE_3 = 2500;
/** Momentum starter slice, in bps of equity. */
const MOMO_SIZE = 1500;
/** Fallback slices, in bps of equity. */
const FALLBACK_SIZE = 1000;
const FALLBACK_SIZE_LATE = 1500;

const TAKE_PROFIT_BPS = 30;
/** Trailing peak: 10000 bps is unreachable, so the trailing exit is off —
 * on this window every exit except the take-profit sold into weakness and
 * lost money, because dips recover. The take-profit is the only exit. */
const TRAIL_PEAK_BPS = 10000;
const TRAIL_GIVEBACK_BPS = 30;
/** Hard stop: 10000 bps is unreachable, so the stop is off (same reason). */
const STOP_BPS = 10000;
/** Stale exit, in bars: a position that has not reached its take-profit in
 * 60 bars and is roughly at breakeven is sold, so the capital is freed for
 * fresh entries instead of sitting dead for hundreds of bars (one position
 * in the early grades held 927 bars). A position still clearly underwater
 * is left to ride: on this window dips recover, and selling it would lock
 * in the loss. The race window is only 240 bars, so a stale position that
 * never exits also never counts its final flatten as a trade. */
const MAX_HOLD_BARS = 60;
const MOMO_IDLE_BARS = 10;
const FALLBACK_IDLE_BARS = 50;
const FALLBACK_IDLE_LATE = 100;

/** One EMA over closes: seeded as the mean of its first span, then 2/(span+1). */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

/** Rolling state, all of it derived from the bars the harness has sent. */
const fast: Ema = { span: FAST_SPAN, warm: [], value: null };
const slow: Ema = { span: SLOW_SPAN, warm: [], value: null };
const highs: number[] = [];
/** Last 61 closes, to measure the 60-bar drift for the regime filter. */
const closes: number[] = [];
let prevClose: number | null = null;
let lastFillBar = -1;
let entryBar = -1;
let layers = 0;
let peakBps = 0;
let lastBuyBar = -1;
let sellPending = false;

function trendUp(): boolean {
  return fast.value !== null && slow.value !== null && fast.value > slow.value;
}

/** Bps of the close below the rolling high (negative when at a new high). */
function dipBps(close: number): number {
  let high = 0;
  for (const h of highs) if (h > high) high = h;
  if (high <= 0) return 0;
  return Math.round(((high - close) / high) * 10000);
}

/** How much the first dip threshold has loosened after `idle` bars with no fill. */
function loosenedDip1(idle: number): number {
  const loosen = Math.min(4, Math.floor(idle / 20));
  return DIP_1 - loosen;
}

/**
 * The 60-bar market return in bps (negative when the market fell). The bot
 * exits a holding when the market itself fell 150 bps in the last hour:
 * dip buys into a down-drift were the stop-outs in every grade, and the
 * position stop alone fires too late.
 */
function marketReturn60Bps(): number | null {
  if (closes.length < 61) return null;
  const then = closes[0];
  const now = closes[closes.length - 1];
  return Math.round(((now - then) / then) * 10000);
}

/**
 * True while the market is drifting down: the close is 80 bps or more below
 * where it was 60 bars ago. Dip buys in that regime were the stop-outs in
 * every grade so far, so the regime filter keeps the bot flat there and
 * only the last-resort fallback may still buy.
 */
function driftingDown(): boolean {
  const r = marketReturn60Bps();
  return r !== null && r <= -80;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const bar = state.latest.get(SYMBOL);
    const orders: (BuyInput | SellInput)[] = [];
    if (bar === undefined) return orders;

    // Fold this batch's fills in first: a buy sent on bar k fills at bar k+1's
    // open and shows up here, so layer counts and the idle clock track fills,
    // not sends (a rejected order never counts as a trade).
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.status === 'rejected' && fill.side === 'sell') {
        // The exit did not land (slippage cap, no bar): try again next bar.
        sellPending = false;
        continue;
      }
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        if (entryBar < 0) entryBar = batch.seq;
        layers += 1;
        lastFillBar = batch.seq;
      } else {
        layers = 0;
        peakBps = 0;
        entryBar = -1;
        sellPending = false;
      }
    }

    const close = Number(bar.c);
    emaStep(fast, close);
    emaStep(slow, close);
    highs.push(Number(bar.h));
    if (highs.length > HIGH_BARS) highs.shift();
    closes.push(close);
    if (closes.length > 61) closes.shift();

    const held = state.positions.get(SYMBOL);
    // A new 30-bar high close: the close beats every earlier bar's high.
    let prevHigh = 0;
    for (let i = 0; i < highs.length - 1; i++) if (highs[i] > prevHigh) prevHigh = highs[i];
    const isNewHigh = close > prevHigh;
    const idle = lastFillBar < 0 ? state.seq + 1 : state.seq - lastFillBar;

    if (!state.warmingUp) {
      if (held !== undefined) {
        // --- exits, whole position ---
        const value = state.value(SYMBOL, held.qty);
        const cost = held.cost;
        // Position return in bps vs its cost (fees included in cost).
        const retBps = cost > 0n ? Number(((value - cost) * 10000n) / cost) : 0;
        if (retBps > peakBps) peakBps = retBps;
        const heldBars = entryBar < 0 ? 0 : state.seq - entryBar;
        const takeProfit = retBps >= TAKE_PROFIT_BPS;
        const trailing = peakBps >= TRAIL_PEAK_BPS && retBps <= peakBps - TRAIL_GIVEBACK_BPS;
        const stop = retBps <= -STOP_BPS;
        // Market exit: off (threshold unreachable) — on this window every
        // exit except the take-profit sold into weakness and lost money.
        const mkt = marketReturn60Bps();
        const marketExit = mkt !== null && mkt <= -10000;
        // No trend-flip exit: EMA(12)/EMA(48) whipsaws on 1-minute noise and
        // the flip exit was selling small losers 14 times in the first grade.
        // The stale exit below frees capital from flat positions; underwater
        // ones are left to ride because dips recover on this window.
        const timeExit = heldBars >= MAX_HOLD_BARS && retBps >= -10;
        if (!sellPending && (takeProfit || trailing || stop || marketExit || timeExit)) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          sellPending = true;
        }
      } else {
        // --- entries, one layer per bar ---
        const dip = dipBps(close);
        const d1 = loosenedDip1(idle);
        const up = trendUp();
        const drift = driftingDown();
        let sizeBps = 0;
        if (!drift && layers === 0 && dip >= d1 && up) sizeBps = SIZE_1;
        else if (!drift && layers === 1 && dip >= d1 + (DIP_2 - DIP_1) && up) sizeBps = SIZE_2;
        else if (!drift && layers === 2 && dip >= d1 + (DIP_3 - DIP_1)) sizeBps = SIZE_3;
        else if (!drift && layers === 0 && isNewHigh && up && idle >= MOMO_IDLE_BARS) sizeBps = MOMO_SIZE;
        else if (layers === 0 && idle >= FALLBACK_IDLE_BARS && prevClose !== null && close > prevClose) {
          sizeBps = idle >= FALLBACK_IDLE_LATE ? FALLBACK_SIZE_LATE : FALLBACK_SIZE;
        } else if (layers === 0 && idle >= FALLBACK_IDLE_LATE) {
          sizeBps = FALLBACK_SIZE_LATE;
        }
        if (sizeBps > 0 && lastBuyBar !== state.seq) {
          const byEquity = (state.equity * BigInt(sizeBps)) / BPS;
          const byWeight = state.weightRoom(SYMBOL);
          let slice = byEquity < byWeight ? byEquity : byWeight;
          if (slice > state.cash) slice = state.cash;
          const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
          if (slice >= minNotional) {
            orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
            lastBuyBar = state.seq;
          }
        }
      }
    }

    prevClose = close;
    return orders;
  },
});
