// Pump.fun 6H Paper Sprint bot: selective two-sided momentum with pyramiding.
//
// Most fresh bonding curves are bundled launches that get dumped, and most
// mature curves are already dying. The narrow slice that backtested least
// badly on the dev window was: a coin at least ~90 slots old, holding a few
// SOL of real reserve, with many distinct buyers, real two-sided churn
// (sells present, not a one-wallet vertical), net inflow over the last
// 250 slots, and price rising but not already vertical, sitting near its
// window high. We buy a small first tranche (the harness caps each reply
// at 1% of real reserve anyway), then add only while price holds above
// entry and short-window flow stays positive, so runners get size and
// false starts stay small. Exits: hard stop, trailing stop once in
// profit, flow-fade, and a time limit. A pace probe relaxes the filters
// with tiny stakes only if distinct round trips lag the 20-coin guardrail.
//
// Deterministic: no clock, no randomness, no I/O beyond the shim.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Entry filters (main signal).
const MIN_AGE = 90; // slots since CreateEvent
const MIN_REAL = 4 * SOL;
const MAX_REAL = 45 * SOL;
const WINDOW = 250; // slots of tape for the entry signal
const MIN_NET = 2.5; // SOL net inflow over WINDOW
const MIN_BUYERS = 8; // distinct buyers over WINDOW
const MIN_TOTAL_BUYERS = 15;
const MIN_TRADES = 20;
const MIN_UP = 0.02; // price rise over WINDOW
const MAX_UP = 0.6;
const NEAR_HIGH = 0.93; // price >= this share of window high
const MAX_SELL_RATIO = 0.9; // sell SOL / buy SOL over WINDOW
const MAX_BUYER_SHARE = 0.45;
const MAX_DEV_NET = 1.0; // SOL the creator still net holds from buys

// Sizing.
const FIRST_STAKE = 0.15 * SOL;
const ADD_STAKE = 0.08 * SOL;
const MAX_STAKE = 0.6 * SOL;
const ADD_GAP = 20; // slots between adds
const MIN_BUY = 0.012 * SOL; // above the 0.01 SOL round-trip guardrail

// Exits.
const STOP = 0.14; // sell when liquidation value <= cost * (1 - STOP)
const TRAIL_ARM = 0.25; // trailing stop arms at +25% value
const TRAIL = 0.3; // ...and exits 30% below the peak value
const MAX_HOLD = 600; // slots
const FADE_WINDOW = 60;
const FADE_NET = -0.6; // SOL net outflow over FADE_WINDOW while not winning
const COOLDOWN = 500;
const MAX_ENTRIES = 1;

// Guardrail pace: 20 distinct round trips inside ~6h (~100k slots).
const PACE_HORIZON = 90_000;
const PACE_TARGET = 24;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  trades: Trade[];
  buyers: Set<string>;
  devNet: number;
  entries: number;
  lastExit: number;
  probe: boolean;
}

interface Held {
  entrySlot: number;
  lastAdd: number;
  peakRatio: number;
  spent: number;
  probe: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const roundTripped = new Set<string>();
let firstSlot: number | null = null;

function tapeOf(mint: string): Tape {
  let t = tapes.get(mint);
  if (!t) {
    t = { created: null, creator: null, trades: [], buyers: new Set(), devNet: 0, entries: 0, lastExit: -1e12, probe: false };
    tapes.set(mint, t);
  }
  return t;
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** Liquidation value of the held position over its cost, fees approximated. */
function valueRatio(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const price = priceOf(state, mint);
  if (!pos || price === 0 || pos.cost_lamports === 0n) return 1;
  const gross = Number(pos.token_amount) * price;
  return (gross * 0.9875) / Number(pos.cost_lamports);
}

function windowStats(t: Tape, slot: number, width: number) {
  let net = 0;
  let buySol = 0;
  let sellSol = 0;
  let high = 0;
  let firstPrice = 0;
  const buyers = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= slot - width) continue;
    if (firstPrice === 0) firstPrice = tr.price;
    if (tr.price > high) high = tr.price;
    if (tr.buy) {
      net += tr.sol;
      buySol += tr.sol;
      buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol);
    } else {
      net -= tr.sol;
      sellSol += tr.sol;
    }
  }
  let maxShare = 0;
  if (buySol > 0) for (const v of buyers.values()) maxShare = Math.max(maxShare, v / buySol);
  return { net, buySol, sellSol, high, firstPrice, buyers: buyers.size, maxShare };
}

function ingest(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const e of batch.events) {
    const t = tapeOf(e.mint);
    touched.add(e.mint);
    if (e.event === 'CreateEvent') {
      t.created = e.slot;
      t.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      const sol = Number(e.sol_amount) / SOL;
      const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
      t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
      if (e.is_buy) t.buyers.add(e.user);
      if (t.creator !== null && e.user === t.creator) t.devNet += e.is_buy ? sol : -sol;
      // Prune old tape; keep enough for the widest window plus margin.
      while (t.trades.length > 0 && t.trades[0].slot <= batch.slot - 1200) t.trades.shift();
      if (t.trades.length > 800) t.trades.splice(0, t.trades.length - 800);
    }
  }
  return touched;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot === null) firstSlot = batch.slot;
  const touched = ingest(batch);
  const orders: OrderInput[] = [];
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports();

  // Track fills: a filled sell of a held mint closes its round trip.
  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'sell' && held.has(f.mint)) {
      roundTripped.add(f.mint);
      const t = tapes.get(f.mint);
      if (t) t.lastExit = batch.slot;
      held.delete(f.mint);
    }
    if (f.status === 'filled' && f.side === 'buy') {
      const h = held.get(f.mint);
      if (h) h.spent += Number(f.quote_lamports);
    }
  }
  // Drop held records the account no longer shows (complete/flatten closes).
  for (const mint of [...held.keys()]) {
    const pendingBuy = [...state.pending.values()].some((p) => p.order.side === 'buy' && p.order.mint === mint);
    if (!state.positions.has(mint) && !pendingBuy) {
      roundTripped.add(mint);
      held.delete(mint);
    }
  }

  const pendingMints = new Set([...state.pending.values()].map((p) => p.order.mint));

  // ---- exits first, so slots free up for entries in the same reply ----
  for (const [mint, h] of held) {
    if (!state.positions.has(mint) || pendingMints.has(mint)) continue;
    const ratio = valueRatio(state, mint);
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const t = tapes.get(mint);
    const fade = t ? windowStats(t, batch.slot, FADE_WINDOW).net : 0;
    const curve = state.curves.get(mint);
    const exit =
      (curve !== undefined && curve.complete) ||
      ratio <= 1 - STOP ||
      (h.peakRatio >= 1 + TRAIL_ARM && ratio <= h.peakRatio * (1 - TRAIL)) ||
      batch.slot - h.entrySlot >= MAX_HOLD ||
      (fade <= FADE_NET && ratio < 1.05 && batch.slot - h.entrySlot >= 60);
    if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
      const pos = state.positions.get(mint)!;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      pendingMints.add(mint);
      free -= tx;
    }
  }

  // ---- adds into strength ----
  for (const [mint, h] of held) {
    if (h.probe || pendingMints.has(mint)) continue;
    if (batch.slot - h.lastAdd < ADD_GAP || h.spent >= MAX_STAKE) continue;
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    const ratio = valueRatio(state, mint);
    const t = tapes.get(mint);
    if (!t || ratio < 0.98) continue;
    if (windowStats(t, batch.slot, FADE_WINDOW).net <= 0) continue;
    const cap = Number(state.maxBuyLamports(mint));
    const amount = Math.min(ADD_STAKE, cap, MAX_STAKE - h.spent);
    if (amount < MIN_BUY || free < BigInt(Math.floor(amount)) + tx) continue;
    orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: 5_000 });
    pendingMints.add(mint);
    h.lastAdd = batch.slot;
    free -= BigInt(Math.floor(amount)) + tx;
  }

  // ---- entries ----
  const elapsed = batch.slot - firstSlot;
  const paceNeeded = Math.min(PACE_TARGET, Math.floor((elapsed / PACE_HORIZON) * PACE_TARGET));
  const behindPace = roundTripped.size + held.size < paceNeeded;
  let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
  // Rank touched candidates by window net inflow, strongest first.
  const candidates: { mint: string; net: number; probe: boolean }[] = [];
  for (const mint of touched) {
    if (held.has(mint) || pendingMints.has(mint)) continue;
    const t = tapes.get(mint)!;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || t.created === null) continue;
    if (t.entries >= MAX_ENTRIES || batch.slot - t.lastExit < COOLDOWN) continue;
    const age = batch.slot - t.created;
    const real = Number(curve.real_quote_reserves);
    const w = windowStats(t, batch.slot, WINDOW);
    const price = priceOf(state, mint);
    const up = w.firstPrice > 0 ? price / w.firstPrice - 1 : 0;
    const main =
      age >= MIN_AGE &&
      real >= MIN_REAL &&
      real <= MAX_REAL &&
      w.net >= MIN_NET &&
      w.buyers >= MIN_BUYERS &&
      t.buyers.size >= MIN_TOTAL_BUYERS &&
      t.trades.length >= MIN_TRADES &&
      up >= MIN_UP &&
      up <= MAX_UP &&
      price >= w.high * NEAR_HIGH &&
      w.sellSol <= w.buySol * MAX_SELL_RATIO &&
      w.maxShare <= MAX_BUYER_SHARE &&
      t.devNet <= MAX_DEV_NET;
    const probe =
      behindPace &&
      age >= 30 &&
      real >= 1.5 * SOL &&
      real <= MAX_REAL &&
      w.net >= 0.2 &&
      w.buyers >= 3 &&
      price >= w.high * 0.9;
    if (main) candidates.push({ mint, net: w.net, probe: false });
    else if (probe && !roundTripped.has(mint)) candidates.push({ mint, net: w.net, probe: true });
  }
  candidates.sort((a, b) => b.net - a.net || (a.mint < b.mint ? -1 : 1));
  for (const cand of candidates) {
    if (slots <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
    const cap = Number(state.maxBuyLamports(cand.mint));
    const stake = cand.probe ? 0.02 * SOL : FIRST_STAKE;
    const amount = Math.min(stake, cap);
    if (amount < MIN_BUY || free < BigInt(Math.floor(amount)) + tx) continue;
    orders.push({ side: 'buy', mint: cand.mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: 5_000 });
    const t = tapes.get(cand.mint)!;
    t.entries += 1;
    held.set(cand.mint, { entrySlot: batch.slot, lastAdd: batch.slot, peakRatio: 1, spent: 0, probe: cand.probe });
    free -= BigInt(Math.floor(amount)) + tx;
    slots -= 1;
  }
  return orders;
}

await runBot({ onBatch });
