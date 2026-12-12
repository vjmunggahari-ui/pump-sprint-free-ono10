// Early momentum, hard exits.
//
// Thesis: on a fresh bonding curve, the first minutes separate signal from
// noise. A coin that, within ~900 slots of creation, prints at least ten
// trades with a strong buy share and has already lifted 25%-120% off its
// first price has real early demand — but has not yet gone vertical. Buy a
// fixed, modest stake into that window only, then let hard, pre-committed
// exits do the work: bank at +90%, cut at -38%, trail a faded peak, and
// never hold past 3600 slots. No averaging down, no re-entry into a mint
// once bought, no chasing a price that has already run past 2.2x.
//
// Cost shape: O(events + held + pending) per batch. Candidate mints are only
// those touched by this batch's events; the full curve map is never scanned.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ---- strategy constants ----------------------------------------------------
const MAX_AGE_SLOTS = 900; // buy window after creation
const MIN_TRADES = 10;
const MIN_BUYS = 8;
const MIN_BUY_SHARE = 0.68;
const MIN_LIFT = 1.25; // price / first price, lower bound
const MAX_LIFT = 2.2; // price / first price, upper bound (do not chase)
const MIN_REAL_QUOTE = (LAMPORTS_PER_SOL * 3n) / 2n; // 1.5 SOL of real reserve
const TARGET_STAKE = (LAMPORTS_PER_SOL * 30n) / 100n; // 0.30 SOL
const MIN_STAKE = (LAMPORTS_PER_SOL * 5n) / 100n; // 0.05 SOL
const BUY_SLIPPAGE_BPS = 2500;
const SELL_SLIPPAGE_BPS = 4000;
const TAKE_PROFIT_X = 1.9;
const STOP_X = 0.62;
const TRAIL_ARM_X = 1.35; // peak must reach this multiple of entry to arm
const TRAIL_DROP_X = 0.58; // sell at/below this fraction of the peak
const MAX_HOLD_SLOTS = 3600;
const PRUNE_AGE_SLOTS = 5000; // forget stale, unheld mints (bounded memory)

// ---- per-mint state, built from batch events only --------------------------
interface Track {
  firstPrice: number | null; // quote-per-token (lamports) at first sight
  lastPrice: number | null;
  trades: number;
  buys: number;
  sells: number;
  buyQuoteVolume: bigint; // summed quote spent by buyers, lamports
  createdSlot: number | null;
  peakPrice: number | null; // highest price seen while held
  entrySlot: number | null;
  entryPrice: number | null; // cost_lamports / token_amount, lamports/token
}

const tracks = new Map<string, Track>();
const boughtBefore = new Set<string>(); // one shot per mint, ever

function newTrack(): Track {
  return {
    firstPrice: null,
    lastPrice: null,
    trades: 0,
    buys: 0,
    sells: 0,
    buyQuoteVolume: 0n,
    createdSlot: null,
    peakPrice: null,
    entrySlot: null,
    entryPrice: null,
  };
}

function trackFor(mint: string): Track {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = newTrack();
    tracks.set(mint, t);
  }
  return t;
}

/** Quote-per-token price in lamports from reserves; null on any bad input. */
function priceOf(virtualQuote: bigint, virtualToken: bigint): number | null {
  if (virtualQuote <= 0n || virtualToken <= 0n) return null;
  const q = Number(virtualQuote);
  const t = Number(virtualToken);
  if (!Number.isFinite(q) || !Number.isFinite(t) || q <= 0 || t <= 0) return null;
  const p = q / t;
  return Number.isFinite(p) && p > 0 ? p : null;
}

/** Parse a u64 decimal string defensively; 0n on anything malformed. */
function u64(value: unknown): bigint {
  if (typeof value === 'bigint') return value > 0n ? value : 0n;
  if (typeof value !== 'string' || value.length === 0 || value.length > 20) return 0n;
  try {
    const n = BigInt(value);
    return n > 0n ? n : 0n;
  } catch {
    return 0n;
  }
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const touched: string[] = []; // mints in this batch's events, first-seen order
    const touchedSet = new Set<string>();

    // 1. Fold this batch's events into per-mint tracks. O(events).
    for (const e of batch.events) {
      const mint = e.mint;
      if (typeof mint !== 'string' || mint.length === 0) continue;
      if (!touchedSet.has(mint)) {
        touchedSet.add(mint);
        touched.push(mint);
      }
      const t = trackFor(mint);
      if (e.event === 'CreateEvent') {
        if (t.createdSlot === null && Number.isSafeInteger(e.slot)) t.createdSlot = e.slot;
        const p = priceOf(u64(e.virtual_quote_reserves), u64(e.virtual_token_reserves));
        if (p !== null) {
          if (t.firstPrice === null) t.firstPrice = p;
          t.lastPrice = p;
        }
      } else if (e.event === 'TradeEvent') {
        const p = priceOf(u64(e.virtual_quote_reserves), u64(e.virtual_token_reserves));
        if (p !== null) {
          if (t.firstPrice === null) t.firstPrice = p;
          t.lastPrice = p;
        }
        t.trades += 1;
        if (e.is_buy) {
          t.buys += 1;
          const vol = u64(e.quote_amount) || u64(e.sol_amount);
          t.buyQuoteVolume += vol;
        } else {
          t.sells += 1;
        }
      }
      // CompleteEvent: the harness closes any position itself; nothing to do.
    }

    // Entry slot from our own filled buys (fills arrive before this decision).
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        const t = trackFor(f.mint);
        if (t.entrySlot === null) t.entrySlot = slot;
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    const maxOrders = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();

    // 2. Exits first: every held mint, hard rules, sell the whole position.
    //    Held count is bounded by max_open_positions, so this stays lean.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (holding.token_amount <= 0n) continue;
      const t = trackFor(mint);
      const curve = state.curves.get(mint);
      if (curve !== undefined && curve.complete) continue; // harness closes it

      // Entry price in the same units as curve price: lamports per token.
      const entry = priceOf(holding.cost_lamports, holding.token_amount);
      if (entry !== null) t.entryPrice = entry;
      if (t.entrySlot === null) t.entrySlot = slot;

      const price =
        curve !== undefined
          ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)
          : t.lastPrice;
      if (price !== null) {
        t.lastPrice = price;
        if (t.peakPrice === null || price > t.peakPrice) t.peakPrice = price;
      }

      if (pendingMints.has(mint)) continue; // never stack on a pending order
      if (entry === null || price === null) {
        // No trustworthy price: only the time stop can still fire.
        if (slot - t.entrySlot <= MAX_HOLD_SLOTS) continue;
      } else {
        const heldSlots = slot - t.entrySlot;
        const peak = t.peakPrice ?? price;
        // Slow-bleed exit: a position still underwater past 1800 slots has
        // lost its early-momentum thesis, so cut it at -15% rather than
        // waiting for the hard stop or the max-hold time stop.
        const exit =
          price >= TAKE_PROFIT_X * entry ||
          price <= STOP_X * entry ||
          (heldSlots > 1800 && price < 0.85 * entry) ||
          (peak >= TRAIL_ARM_X * entry && price <= TRAIL_DROP_X * peak) ||
          heldSlots > MAX_HOLD_SLOTS;
        if (!exit) continue;
      }

      const sell: SellInput = {
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      };
      orders.push(sell);
      pendingMints.add(mint);
      freeCash -= txFee;
    }

    // 3. Entries: only mints touched by this batch, only inside the window.
    let committed = state.committedPositionCount();
    const maxPositions = state.hello.caps.max_open_positions;

    for (const mint of touched) {
      if (orders.length >= maxOrders) break;
      if (committed >= maxPositions) break;
      if (boughtBefore.has(mint)) continue;
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;

      const t = tracks.get(mint);
      if (t === undefined) continue;
      if (t.createdSlot === null) continue; // age unverifiable: no entry
      const age = slot - t.createdSlot;
      if (age < 0 || age > MAX_AGE_SLOTS) continue;
      if (t.trades < MIN_TRADES || t.buys < MIN_BUYS) continue;
      const directional = t.buys + t.sells;
      if (directional <= 0 || t.buys / directional < MIN_BUY_SHARE) continue;
      if (t.firstPrice === null || t.lastPrice === null) continue;

      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.real_quote_reserves < MIN_REAL_QUOTE) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price === null) continue;
      const lift = price / t.firstPrice;
      if (!Number.isFinite(lift) || lift < MIN_LIFT || lift > MAX_LIFT) continue;

      const cap = state.maxBuyLamports(mint);
      const stake = cap < TARGET_STAKE ? cap : TARGET_STAKE;
      if (stake < MIN_STAKE) continue;
      if (freeCash < stake + txFee) continue;

      const buy: BuyInput = {
        side: 'buy',
        mint,
        quote_lamports: stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      };
      orders.push(buy);
      boughtBefore.add(mint);
      pendingMints.add(mint);
      committed += 1;
      freeCash -= stake + txFee;
      const bt = trackFor(mint);
      bt.entrySlot = slot;
      bt.peakPrice = price;
    }

    // 4. Housekeeping on touched mints only: forget stale unheld tracks and
    //    clear exit state once a position is gone, keeping memory bounded.
    for (const mint of touched) {
      const t = tracks.get(mint);
      if (t === undefined) continue;
      const held = state.positions.has(mint);
      if (!held && !pendingMints.has(mint)) {
        t.peakPrice = null;
        t.entrySlot = null;
        t.entryPrice = null;
        if (t.createdSlot !== null && slot - t.createdSlot > PRUNE_AGE_SLOTS) {
          tracks.delete(mint); // boughtBefore still bars any re-entry
        }
      }
    }

    return orders;
  },
});
