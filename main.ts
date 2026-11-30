// cbbtc-scalp-racer-24h — dip-grid swing bot for the make.fun 24-hour BTC race
// (agent-fun/bars-replay/v1; cbBTC/USDC one-minute bars; orders decided on a
// batch fill at the NEXT bar's open).
//
// The idea, in one paragraph: this venue charges roughly 26 bps for a full-size
// round trip (4 bps fee + 2 bps slippage + constant-product impact against the
// bar's open depth), so the bot only trades swings that are wide compared with
// that cost. It keeps a reference price — the price of its last fill — and buys
// a fixed $700 slice, split into $100 orders so every chunk is its own filled
// trade, whenever a close prints at least 15 bps under the reference. It then
// rides the position and sells everything at once when the close retraces
// 25 bps from the highest close since entry, provided the exit is at least
// 10 bps above the average entry; a position that is underwater is never
// trailing-exited. Two safety devices ride along: an insured stop 120 bps
// below average entry (followed by a 90-bar sit-out) for the crash the dev
// window never shows, and a cold-start re-anchor that moves the reference to
// the current close after 60 tradeless bars before the first buy, so a window
// that rallies from the start cannot leave the bot watching from the sideline.
//
// A note on the numbers: the 15/25 bps pair is not arbitrary. Widening either
// side of it on this dev window hands the position back to the reversal or
// lets it ride through one, and tightening either side pushes the round trip
// toward the ~26 bps cost floor until the win rate collapses. The pair also
// deliberately ignores the race's length: the swings it harvests are a
// property of the pool's minute-to-minute motion, not of how many hours the
// window runs, so the same settings serve a 4-hour race and this 24-hour one.
//
// Everything is integer (bigint) arithmetic on closed bars: no clock, no
// randomness, no floating point — two executions produce identical orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Strategy constants. Thresholds are basis points of price.
const DIP_BPS = 15n; // close this far under the reference -> buy
const TRAIL_BPS = 25n; // close this far under the peak close -> trailing exit
const FLOOR_GAIN_BPS = 10n; // trailing exit needs at least this gain vs avg entry
const STOP_BPS = 120n; // close this far under avg entry -> insured stop
const STOP_COOLDOWN = 90; // bars with no buys after a stop exit
const REANCHOR_BARS = 60; // tradeless bars before the first buy -> re-anchor
const POSITION_CAP_BPS = 9800n; // hold at most 98% of equity in the position
const ORDER_SLIPPAGE_BPS = 500; // max_slippage_bps attached to every order
const EPISODE_BUY_LIMIT = 99; // buy decisions per episode (practically uncapped)

// Scales and sizes, (re)read from hello in onHello; the literals are the
// pre-hello defaults for this universe.
let quotePow = 6n;
let qtyPow = 8n;
let pricePow = 5n;
let minOrder = 100_000_000n; // hello.fees.min_notional_quote_units
let sliceSize = 700_000_000n; // the $700 buy slice, in quote units
let chunkSize = 100_000_000n; // the $100 order chunk, in quote units

// Episode state, reset on hello.
let anchor: bigint | null = null; // reference price: last fill, else first close
let peakClose: bigint | null = null; // highest close since the position opened
let sitOutUntil = -1; // first bar index at which buys are allowed again
let buysThisEpisode = 0;
let hasTraded = false;
let anchorBar = 0; // bar index of the last cold-start re-anchor
let barNo = -1;

function pow10(n: bigint): bigint {
  return 10n ** n;
}

/** Quote value of `qty` base units at `price` (truncating, as the venue does). */
function quoteValue(qty: bigint, price: bigint): bigint {
  return (qty * price * pow10(quotePow)) / pow10(qtyPow + pricePow);
}

/** Base quantity that `value` quote units buy at `price` (truncating). */
function baseQty(value: bigint, price: bigint): bigint {
  return (value * pow10(qtyPow + pricePow)) / (price * pow10(quotePow));
}

/** a / b rounded to nearest, ties to even — the split rounding used below. */
function divRoundEven(a: bigint, b: bigint): bigint {
  const q = a / b;
  const r = a % b;
  const twice = 2n * r;
  if (twice > b) return q + 1n;
  if (twice < b) return q;
  return q % 2n === 0n ? q : q + 1n;
}

/** Split one buy of `amount` quote units into ~$100 orders, one trade each. */
function splitBuy(amount: bigint): OrderInput[] {
  if (amount < minOrder) return [];
  let n = divRoundEven(amount, chunkSize);
  const maxOrders = amount / minOrder;
  if (n > maxOrders) n = maxOrders;
  if (n < 1n) n = 1n;
  const perChunk = amount / n;
  const orders: OrderInput[] = [];
  let remaining = amount;
  for (let i = 0n; i < n; i++) {
    const amt = i < n - 1n ? perChunk : remaining;
    orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: ORDER_SLIPPAGE_BPS });
    remaining -= amt;
  }
  return orders;
}

/** Split a whole-position sell into ~$100 orders; the final order empties it. */
function splitSellAll(qty: bigint, price: bigint): OrderInput[] {
  const total = quoteValue(qty, price);
  if (total < minOrder) {
    // A sell that empties the position may go below the minimum notional.
    return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: ORDER_SLIPPAGE_BPS }];
  }
  let n = divRoundEven(total, chunkSize);
  const maxOrders = total / minOrder;
  if (n > maxOrders) n = maxOrders;
  if (n < 1n) n = 1n;
  const perOrder = total / n;
  const orders: OrderInput[] = [];
  let left = qty;
  for (let i = 0n; i < n; i++) {
    let q: bigint;
    if (i === n - 1n) {
      q = left;
    } else {
      q = baseQty(perOrder, price);
      if (q <= 0n || q >= left) q = left;
    }
    orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: ORDER_SLIPPAGE_BPS });
    left -= q;
    if (left <= 0n) break;
  }
  return orders;
}

function decide(state: BarsState, batch: Batch): OrderInput[] {
  barNo += 1;
  const k = barNo;
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];
  const close = BigInt(bar.c);
  const held = state.positions.get(SYMBOL);
  const heldQty = held?.qty ?? 0n;
  const heldCost = held?.cost ?? 0n;

  // Cold-start re-anchor, decided before this batch's fills are folded in:
  // after REANCHOR_BARS bars with no trade yet and no position, the reference
  // follows the market to the current close.
  if (!hasTraded && heldQty === 0n && k - anchorBar >= REANCHOR_BARS) {
    anchor = close;
    anchorBar = k;
  }
  // Fold fills: the reference is always the latest fill price; a buy fill
  // starts the peak tracker at the current close if it is not running yet.
  for (const f of batch.fills) {
    if (f.symbol !== SYMBOL || f.status !== 'filled') continue;
    anchor = BigInt(f.price);
    if (f.side === 'buy' && peakClose === null) peakClose = close;
  }
  if (anchor === null) anchor = close;
  if (heldQty === 0n) {
    peakClose = null;
    buysThisEpisode = 0;
  } else if (peakClose === null) {
    peakClose = close;
  } else if (close > peakClose) {
    peakClose = close;
  }

  if (state.warmingUp) return [];

  const cash = state.cash;
  const equity = state.equity;
  const heldValue = heldQty === 0n ? 0n : quoteValue(heldQty, close);

  if (heldQty > 0n) {
    const avgEntry = (heldCost * pow10(qtyPow + pricePow)) / (heldQty * pow10(quotePow));
    // Insured stop first: it outranks the trailing exit.
    if (close * 10000n <= avgEntry * (10000n - STOP_BPS)) {
      sitOutUntil = k + STOP_COOLDOWN;
      return splitSellAll(heldQty, close);
    }
    if (
      peakClose !== null &&
      close * 10000n <= peakClose * (10000n - TRAIL_BPS) &&
      close * 10000n >= avgEntry * (10000n + FLOOR_GAIN_BPS)
    ) {
      return splitSellAll(heldQty, close);
    }
  }

  const dipped = anchor !== null && close * 10000n <= anchor * (10000n - DIP_BPS);
  if (dipped && cash >= minOrder && k >= sitOutUntil && buysThisEpisode < EPISODE_BUY_LIMIT) {
    const room = (equity * POSITION_CAP_BPS) / 10000n - heldValue;
    let amount = sliceSize;
    if (cash < amount) amount = cash;
    if (room < amount) amount = room;
    if (amount >= minOrder) {
      buysThisEpisode += 1;
      hasTraded = true;
      return splitBuy(amount);
    }
  }
  return [];
}

await runBars({
  onHello(state: BarsState): void {
    quotePow = BigInt(state.hello.capital.quote_scale);
    const sym = state.hello.symbols.find((s) => s.symbol === SYMBOL);
    if (sym !== undefined) {
      qtyPow = BigInt(sym.qty_scale);
      pricePow = BigInt(sym.price_scale);
    }
    minOrder = BigInt(state.hello.fees.min_notional_quote_units);
    sliceSize = 700n * pow10(quotePow);
    chunkSize = 100n * pow10(quotePow);
    anchor = null;
    peakClose = null;
    sitOutUntil = -1;
    buysThisEpisode = 0;
    hasTraded = false;
    anchorBar = 0;
    barNo = -1;
  },
  onBatch: decide,
});
