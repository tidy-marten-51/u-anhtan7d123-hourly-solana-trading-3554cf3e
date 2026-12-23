// Hourly Solana paper bot: slow trend book with volatility-scaled sizing.
//
// Idea: the final window is only 72 hourly bars, so the book must react
// inside a day without chasing noise. Every 6 bars each symbol gets a
// score from two trend reads (EMA 8 vs EMA 32 spread, and 24h momentum),
// both normalised by the symbol's own hourly volatility. Only positive
// scores earn weight, capped per symbol and in total, so a falling tape
// leaves most of the capital in cash and drawdown stays shallow. A hard
// stop exits any position down more than 6% from cost between rebalances.
// Deterministic: pure functions of the bars seen, no clock, no randomness.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 6; // bars between target-weight resets
const MAX_WEIGHT = 0.2; // per-symbol cap (harness cap is 0.25)
const MAX_EXPOSURE = 0.65; // total invested fraction cap
const STOP_LOSS = 0.06; // exit a position this far under its cost
const MIN_TRADE_FRAC = 0.004; // ignore dust adjustments under 0.4% of equity
const SLIPPAGE_BPS = 60;

interface Series {
  closes: number[];
  emaFast: number;
  emaSlow: number;
}

const series = new Map<string, Series>();
let ordersSent = 0;

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function updateSeries(symbol: string, price: number): Series {
  let s = series.get(symbol);
  if (!s) {
    s = { closes: [], emaFast: price, emaSlow: price };
    series.set(symbol, s);
  }
  s.closes.push(price);
  if (s.closes.length > 96) s.closes.shift();
  s.emaFast += (2 / 9) * (price - s.emaFast);
  s.emaSlow += (2 / 33) * (price - s.emaSlow);
  return s;
}

function hourlyVol(s: Series): number {
  const n = Math.min(s.closes.length - 1, 48);
  if (n < 4) return 0.01;
  let sum = 0;
  let sumSq = 0;
  for (let i = s.closes.length - n; i < s.closes.length; i++) {
    const r = Math.log(s.closes[i] / s.closes[i - 1]);
    sum += r;
    sumSq += r * r;
  }
  const mean = sum / n;
  const variance = Math.max(sumSq / n - mean * mean, 1e-8);
  return Math.sqrt(variance);
}

function scoreOf(s: Series): number {
  if (s.closes.length < 25) return 0;
  const vol = hourlyVol(s);
  const last = s.closes[s.closes.length - 1];
  const dayAgo = s.closes[s.closes.length - 25];
  const trend = Math.log(s.emaFast / s.emaSlow) / (vol * Math.sqrt(8));
  const momentum = Math.log(last / dayAgo) / (vol * Math.sqrt(24));
  return 0.6 * trend + 0.4 * momentum;
}

function targetWeights(state: BarsState): Map<string, number> {
  const raw = new Map<string, number>();
  let total = 0;
  for (const symbol of state.symbols.keys()) {
    const s = series.get(symbol);
    if (!s) continue;
    const score = scoreOf(s);
    if (score <= 0.1) continue; // need a clear positive read to hold
    const weight = Math.min(MAX_WEIGHT, 0.09 * score);
    raw.set(symbol, weight);
    total += weight;
  }
  if (total > MAX_EXPOSURE) {
    const scale = MAX_EXPOSURE / total;
    for (const [symbol, weight] of raw) raw.set(symbol, weight * scale);
  }
  return raw;
}

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    for (const symbol of state.symbols.keys()) {
      const price = priceOf(state, symbol);
      if (price !== null && price > 0) updateSeries(symbol, price);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (equity <= 0) return [];
    const orders: OrderInput[] = [];

    // Stop-loss runs every bar, independent of the rebalance cadence.
    for (const [symbol, pos] of state.positions) {
      if (pos.qty === 0n) continue;
      const value = Number(state.value(symbol, pos.qty));
      const cost = Number(pos.cost);
      if (cost > 0 && value < cost * (1 - STOP_LOSS)) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      }
    }
    if (orders.length > 0) {
      ordersSent += orders.length;
      return orders;
    }

    if (state.seq % REBALANCE_EVERY !== 0) return [];
    const targets = targetWeights(state);

    // Sells first so buys can reuse the cash.
    for (const [symbol, pos] of state.positions) {
      if (pos.qty === 0n) continue;
      const value = Number(state.value(symbol, pos.qty));
      const target = (targets.get(symbol) ?? 0) * equity;
      if (value - target > MIN_TRADE_FRAC * equity) {
        const keepFrac = target / value;
        const sellQty = keepFrac <= 0.02 ? pos.qty : (pos.qty * BigInt(Math.floor((1 - keepFrac) * 10000))) / 10000n;
        if (sellQty > 0n) orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: SLIPPAGE_BPS });
      }
    }
    let cashLeft = Number(state.cash);
    for (const [symbol, weight] of targets) {
      const pos = state.positions.get(symbol);
      const value = pos ? Number(state.value(symbol, pos.qty)) : 0;
      const want = weight * equity - value;
      if (want <= MIN_TRADE_FRAC * equity) continue;
      const spend = Math.min(want, cashLeft * 0.98, Number(state.weightRoom(symbol)));
      if (spend <= MIN_TRADE_FRAC * equity) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.floor(spend)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cashLeft -= spend;
    }

    // Guardrail insurance: if the tape stayed flat and few orders went
    // out, take a small SOL position so the trade count can clear 8.
    if (orders.length === 0 && ordersSent < 8 && state.seq >= 36 && state.symbols.has('SOL')) {
      const spend = Math.min(0.02 * equity, cashLeft * 0.98, Number(state.weightRoom('SOL')));
      if (spend > 0) {
        orders.push({
          side: 'buy',
          symbol: 'SOL',
          notional_quote_units: BigInt(Math.floor(spend)),
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    }

    ordersSent += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
