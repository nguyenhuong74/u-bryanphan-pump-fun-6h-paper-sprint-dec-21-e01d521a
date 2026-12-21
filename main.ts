// Survivor-and-Graduation Surfer — a deterministic paper-trading bot for
// make.fun's pumpfun-replay/v2 harness (agent-fun/replay/v2).
//
// Protocol in one breath: the harness sends one `hello` line (capital, caps,
// fees, latency), then one `batch` line per slot carrying that slot's chain
// events, marks for held coins, fills for earlier orders and the account.
// For every batch this bot answers one reply line with its `orders` (buys and
// sells) for that slot; orders fill a couple of slots later. A final `done`
// line ends the run. No randomness, no wall clock, no network: the same
// batches always produce the same orders, byte for byte.
//
// Strategy, from replaying the dev window in 6-hour chunks the way the final
// window will run (decisions only after a whole slot's batch, fills two
// slots later): chasing fresh-coin momentum lost money in every chunk —
// fees plus adverse selection. Two signals held up instead, and the bot is
// built around them in priority order:
//
//   1. Survivors: coins still alive and attracting broad buying more than
//      ~10,000 slots after creation, with at least 10 SOL of real reserves
//      and price at least twice the create price. These are the main stake.
//   2. Near-graduation: curves holding 35+ SOL of real reserves with strong
//      recent buying; a quick, small scalp toward completion.
//   3. Fillers: tiny stakes on deep, older curves (and, late in the window,
//      established trends) so the book still round-trips at least 20
//      distinct coins for the guardrail without risking much on them.
//
// Every position exits on its tier's take-profit, stop-loss or time stop,
// judged on estimated net sell proceeds versus cost. One buy per coin, ever.
// Entries stop in the last half hour and everything is sold before the
// window ends. Paper money only: no real wallet, key or network is touched.

import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000;
const RECENT_SLOTS = 600; // recent-flow window for every signal
const BUY_SLIPPAGE_BPS = 2500;
const SELL_SLIPPAGE_BPS = 10000; // exit certainty beats a slightly worse fill
const ENTRY_CUTOFF_SEC = 5.5 * 3600; // stop opening in the last half hour
const FLATTEN_SEC = 5.85 * 3600; // sell everything before the window ends
const TARGET_DISTINCT = 24; // guardrail is 20; keep a small buffer

interface Tier {
  name: string;
  priority: number;
  stakeSol: number;
  takeProfit: number; // estimated net proceeds / cost
  stopLoss: number;
  maxHoldSlots: number;
}

const SURVIVOR: Tier = { name: 'survivor', priority: 100, stakeSol: 0.5, takeProfit: 1.32, stopLoss: 0.86, maxHoldSlots: 1200 };
const GRADUATION: Tier = { name: 'graduation', priority: 80, stakeSol: 0.05, takeProfit: 1.12, stopLoss: 0.9, maxHoldSlots: 600 };
const DEEP_FILLER: Tier = { name: 'deep', priority: 10, stakeSol: 0.011, takeProfit: 1.05, stopLoss: 0.9, maxHoldSlots: 600 };
const ESTAB_FILLER: Tier = { name: 'estab', priority: 5, stakeSol: 0.011, takeProfit: 1.16, stopLoss: 0.89, maxHoldSlots: 900 };

interface FlowTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: string;
  creator: string;
  createdSlot: number | null;
  firstSeenSlot: number;
  complete: boolean;
  virtualQuote: number; // lamports, latest known
  virtualToken: number; // token base units, latest known
  realQuote: number; // lamports
  createPrice: number; // virtualQuote / virtualToken at creation, 0 if unseen
  buyers: Set<string>;
  flow: FlowTick[];
}

interface PositionMeta {
  entrySlot: number;
  tier: Tier;
}

interface Pending {
  side: 'buy' | 'sell';
  mint: string;
  tier: Tier;
}

let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let txFeeSol = 0.000105;
let cashLamports = 0;
let startTs: number | null = null;
let nowTs = 0;
let orderSeq = 0;

const coins = new Map<string, Coin>();
const positions = new Map<string, { tokens: number; costLamports: number }>();
const meta = new Map<string, PositionMeta>();
const pending = new Map<string, Pending>();
const traded = new Set<string>(); // mints bought or with a buy in flight
const cooldownUntil = new Map<string, number>();
const roundTripped = new Set<string>(); // mints with a filled sell

function coin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: '',
      createdSlot: null,
      firstSeenSlot: slot,
      complete: false,
      virtualQuote: 0,
      virtualToken: 0,
      realQuote: 0,
      createPrice: 0,
      buyers: new Set(),
      flow: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function priceMult(c: Coin): number | null {
  if (c.createPrice <= 0 || c.virtualToken <= 0) return null;
  return c.virtualQuote / c.virtualToken / c.createPrice;
}

/** Estimated SOL received for selling `tokens` into the curve, after curve fees. */
function sellProceedsSol(c: Coin, tokens: number): number {
  if (tokens <= 0 || c.virtualToken <= 0 || c.virtualQuote <= 0) return 0;
  const gross = (c.virtualQuote * tokens) / (c.virtualToken + tokens);
  return (gross / LAMPORTS) * 0.9875 - txFeeSol;
}

function recentFlow(c: Coin, slot: number): { buy: number; sell: number; buyers: number } {
  let buy = 0;
  let sell = 0;
  const buyers = new Set<string>();
  for (let i = c.flow.length - 1; i >= 0; i--) {
    const t = c.flow[i];
    if (slot - t.slot > RECENT_SLOTS) break;
    if (t.buy) {
      buy += t.sol;
      buyers.add(t.user);
    } else {
      sell += t.sol;
    }
  }
  return { buy, sell, buyers: buyers.size };
}

/** Which tier, if any, this coin qualifies for on this batch. */
function tierFor(c: Coin, slot: number, distinct: number, elapsed: number): Tier | null {
  if (c.complete) return null;
  const realSol = c.realQuote / LAMPORTS;
  if (realSol >= 84) return null; // about to complete; fills would be refused
  const mult = priceMult(c);
  const age = slot - (c.createdSlot ?? c.firstSeenSlot);
  const recent = recentFlow(c, slot);
  const recentTotal = recent.buy + recent.sell;
  const buyShare = recentTotal > 0 ? recent.buy / recentTotal : 0;

  // 1. Survivor: old, deep enough, still broadly bought.
  if (
    age >= 10000 &&
    realSol >= 10 &&
    (mult === null || mult >= 2) &&
    recent.buy >= 1.5 &&
    recent.buyers >= 6 &&
    buyShare >= 0.65
  ) {
    return SURVIVOR;
  }

  // 2. Near graduation: strong recent buying into a deep curve.
  if (realSol >= 35 && mult !== null && mult >= 5 && recent.buy >= 3 && buyShare >= 0.7) {
    return GRADUATION;
  }

  if (distinct >= TARGET_DISTINCT) return null;

  // 3. Deep filler: an older, deep curve with a mild buy tilt. Late in the
  // window, if the distinct count is still short of the guardrail, the bar
  // drops — a tiny filler at a small expected loss beats missing it.
  const urgent = elapsed > 3.5 * 3600 && distinct < 22;
  if (
    realSol >= (urgent ? 10 : 12) &&
    age >= (urgent ? 500 : 800) &&
    mult !== null &&
    mult >= 1.5 &&
    recent.buy >= 0.5 &&
    buyShare >= 0.5
  ) {
    return DEEP_FILLER;
  }

  // 4. Established-trend filler, only once a third of the window is gone
  // and the distinct-coin count still needs help.
  if (
    elapsed > 2 * 3600 &&
    realSol >= 10 &&
    mult !== null &&
    mult >= 2 &&
    mult <= 6 &&
    c.buyers.size >= 25 &&
    recent.buy >= 1.5 &&
    recent.buyers >= 6 &&
    buyShare >= 0.65
  ) {
    return ESTAB_FILLER;
  }
  return null;
}

function decide(batch: any): any[] {
  const slot: number = batch.slot;
  const orders: any[] = [];
  const maxOrders = caps.max_orders_per_batch;
  const elapsed = startTs === null ? 0 : nowTs - startTs;

  // --- exits first: freeing a slot matters more than opening a new one ---
  const sellPending = new Set<string>();
  for (const p of pending.values()) if (p.side === 'sell') sellPending.add(p.mint);

  for (const [mint, pos] of positions) {
    if (orders.length >= maxOrders) break;
    if (sellPending.has(mint)) continue;
    const c = coins.get(mint);
    if (!c || c.complete) continue; // the harness closes completed curves itself
    const m = meta.get(mint) ?? { entrySlot: slot, tier: DEEP_FILLER };
    const costSol = pos.costLamports / LAMPORTS;
    const ratio = costSol > 0 ? sellProceedsSol(c, pos.tokens) / costSol : 0;
    const held = slot - m.entrySlot;
    const shouldSell =
      elapsed >= FLATTEN_SEC ||
      ratio >= m.tier.takeProfit ||
      ratio <= m.tier.stopLoss ||
      held >= m.tier.maxHoldSlots;
    if (shouldSell && pos.tokens > 0) {
      const id = `o${++orderSeq}`;
      orders.push({
        side: 'sell',
        client_id: id,
        mint,
        token_amount: String(Math.floor(pos.tokens)),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pending.set(id, { side: 'sell', mint, tier: m.tier });
      sellPending.add(mint);
    }
  }

  // --- entries ---
  if (elapsed >= ENTRY_CUTOFF_SEC) return orders;
  const committed = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === 'buy') committed.add(p.mint);
  let slotsFree = caps.max_open_positions - committed.size;
  if (slotsFree <= 0) return orders;

  let freeCash = cashLamports / LAMPORTS;
  for (const p of pending.values()) freeCash -= txFeeSol;

  const distinctSoFar = new Set<string>([...roundTripped, ...positions.keys()]);
  for (const p of pending.values()) if (p.side === 'buy') distinctSoFar.add(p.mint);

  const touched = new Set<string>();
  for (const e of batch.events ?? []) if (e.event === 'TradeEvent') touched.add(e.mint);

  const candidates: { c: Coin; tier: Tier }[] = [];
  for (const mint of touched) {
    if (traded.has(mint) || positions.has(mint)) continue;
    if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
    const c = coins.get(mint);
    if (!c) continue;
    const tier = tierFor(c, slot, distinctSoFar.size, elapsed);
    if (tier) candidates.push({ c, tier });
  }
  candidates.sort(
    (a, b) => b.tier.priority - a.tier.priority || (a.c.mint < b.c.mint ? -1 : 1),
  );

  for (const { c, tier } of candidates) {
    if (slotsFree <= 0 || orders.length >= maxOrders) break;
    // Fillers never take the last slot a survivor might need, unless the
    // window is nearly over and the distinct count is still short.
    if (tier.priority < 80 && slotsFree <= 1 && elapsed < 4.5 * 3600) continue;
    const capSol = (c.realQuote / LAMPORTS) * (caps.max_order_bps_of_real_reserve / 10000);
    const stake = Math.min(tier.stakeSol, capSol);
    if (stake < 0.0105) continue; // keep every round trip above the guardrail
    if (freeCash < stake + txFeeSol) continue;
    const id = `o${++orderSeq}`;
    orders.push({
      side: 'buy',
      client_id: id,
      mint: c.mint,
      quote_lamports: String(Math.floor(stake * LAMPORTS)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pending.set(id, { side: 'buy', mint: c.mint, tier });
    traded.add(c.mint);
    distinctSoFar.add(c.mint);
    freeCash -= stake + txFeeSol;
    slotsFree -= 1;
  }
  return orders;
}

function applyBatch(batch: any): void {
  for (const f of batch.fills ?? []) {
    const p = pending.get(f.client_id);
    pending.delete(f.client_id);
    if (!p) continue;
    if (p.side === 'buy') {
      if (f.status === 'filled') {
        meta.set(p.mint, { entrySlot: batch.slot, tier: p.tier });
      } else {
        // Rejected or failed: nothing was bought, so the coin may be retried
        // later after a cooldown instead of being burned forever.
        traded.delete(p.mint);
        cooldownUntil.set(p.mint, batch.slot + 600);
      }
    } else if (f.status === 'filled') {
      meta.delete(p.mint);
      roundTripped.add(p.mint);
    }
  }

  cashLamports = Number(batch.account?.cash_lamports ?? cashLamports);
  positions.clear();
  for (const p of batch.account?.positions ?? []) {
    const tokens = Number(p.token_amount);
    if (tokens > 0) {
      positions.set(p.mint, { tokens, costLamports: Number(p.cost_lamports) });
      if (!meta.has(p.mint)) meta.set(p.mint, { entrySlot: batch.slot, tier: DEEP_FILLER });
    }
  }

  for (const mark of batch.marks ?? []) {
    const c = coin(mark.mint, batch.slot);
    c.virtualQuote = Number(mark.virtual_quote_reserves);
    c.virtualToken = Number(mark.virtual_token_reserves);
    c.realQuote = Number(mark.real_quote_reserves);
  }

  for (const e of batch.events ?? []) {
    const ts = Number(e.timestamp ?? 0);
    if (ts > 0) {
      if (startTs === null) startTs = ts;
      if (ts > nowTs) nowTs = ts;
    }
    const c = coin(e.mint, e.slot);
    if (e.event === 'CreateEvent') {
      c.creator = e.creator ?? e.user ?? '';
      c.createdSlot = e.slot;
      c.virtualQuote = Number(e.virtual_quote_reserves);
      c.virtualToken = Number(e.virtual_token_reserves);
      c.realQuote = 0;
      c.createPrice = c.virtualToken > 0 ? c.virtualQuote / c.virtualToken : 0;
    } else if (e.event === 'TradeEvent') {
      c.virtualQuote = Number(e.virtual_quote_reserves);
      c.virtualToken = Number(e.virtual_token_reserves);
      c.realQuote = Number(e.real_quote_reserves);
      const sol = Number(e.quote_amount ?? e.sol_amount ?? 0) / LAMPORTS;
      if (e.is_buy) c.buyers.add(e.user);
      c.flow.push({ slot: e.slot, buy: Boolean(e.is_buy), sol, user: e.user });
      if (c.flow.length > 600) c.flow.splice(0, c.flow.length - 600);
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  const text = line.trim();
  if (!text) continue;
  const msg = JSON.parse(text);
  if (msg.type === 'hello') {
    caps = msg.caps ?? caps;
    const fees = msg.fees ?? {};
    txFeeSol =
      (Number(fees.base_fee_lamports ?? 5000) + Number(fees.priority_fee_lamports ?? 100000)) /
      LAMPORTS;
    cashLamports = Number(msg.capital?.lamports ?? 0);
  } else if (msg.type === 'batch') {
    applyBatch(msg);
    const orders = decide(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
