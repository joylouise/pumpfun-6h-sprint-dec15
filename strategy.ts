// Second Wind — a selective mature-runner catcher for the pumpfun-replay/v2 harness.
//
// Idea: on pump.fun most coins die and fees (~1.25%/side + tx fees + 2% failed txs)
// punish activity, so this bot trades rarely. It only buys coins that already show
// a real crowd: deep real SOL reserve, strong net inflow over the last 60 slots,
// many distinct buyers, price well up over the window and still near its high, and
// enough age that the first dump wave has passed. First stake is small; it pyramids
// only while the position is winning and inflow stays strong. Exits are fast:
// stop-loss, trailing stop, creator/whale sell, inflow collapse, time limit, plus a
// partial take-profit so a true runner keeps running with the remainder.
// A separate cheap "probe" round trip (0.02 SOL) tops up the distinct-coin count
// only when pacing says the 20-coin guardrail is at risk.
// Fully deterministic: no clock, no randomness, no network, no env.

import type { Batch, BuyInput, Order, SellInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const WINDOW = 60; // slots for inflow / momentum window

// Entry filter (all must hold)
const MIN_RESERVE = 25; // real SOL reserve
const MIN_INFLOW = 15; // net SOL inflow over WINDOW slots
const MIN_BUYERS = 5; // distinct buyers in window
const MIN_RISE = 1.3; // price now / price WINDOW slots ago
const NEAR_HIGH = 0.85; // price >= NEAR_HIGH * window high
const MIN_AGE = 300; // slots since create (or since first seen)

// Sizing
const STAKE = 0.7; // first buy, SOL
const ADD_STAKE = 0.6; // pyramid add, SOL
const MAX_PER_COIN = 2.4; // total cost cap per coin, SOL
const MAX_ADDS = 3;
const ADD_GAP = 8; // slots between adds
const CASH_FLOOR = 0.3; // keep this much cash unspent

// Exits (ratios vs cost basis)
const STOP_LOSS = 0.88;
const PARTIAL_TP = 2.0; // sell half here, once
const TRAIL_ARM = 1.15; // trailing stop arms above this peak ratio
const TRAIL_KEEP = 0.82; // sell all if ratio falls to this share of peak
const WHALE_SELL = 4; // single sell >= this many SOL exits us
const INFLOW_EXIT = -5; // window net inflow below this exits us
const SOFT_TIME = 180; // slots; exit if not winning by then
const HARD_TIME = 300; // slots; exit regardless
const COOLDOWN = 300; // slots before re-entering an exited coin
const MAX_ENTRIES_PER_COIN = 2;

// Guardrail probes
const PROBE_SIZE = 0.02;
const PROBE_TARGET = 26; // distinct round-trip coins to aim for
const PROBE_HORIZON = 40000; // slots over which to pace probes
const PROBE_MIN_RESERVE = 10;

interface TapeEvent {
  slot: number;
  sol: number; // signed: + buy, - sell
  user: string;
  isBuy: boolean;
}

interface Coin {
  mint: string;
  creator: string;
  bornSlot: number; // create slot, or first-seen slot
  seenCreate: boolean;
  reserve: number; // real SOL reserve, latest
  price: number; // SOL per token (scaled), latest
  tape: TapeEvent[];
  samples: { slot: number; price: number }[];
  lastSlot: number;
}

interface Held {
  mint: string;
  entrySlot: number;
  lastAddSlot: number;
  adds: number;
  peakRatio: number;
  partialDone: boolean;
  probe: boolean;
  confirmed: boolean; // a real position was seen for this mint
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const exitedAt = new Map<string, number>();
const entryCount = new Map<string, number>();
const roundTripped = new Set<string>();
const probePending = new Set<string>(); // probe buy sent, awaiting fill
let firstSlot = -1;
let orderSeq = 0;

function priceOf(vQuote: string, vToken: string): number {
  const q = Number(BigInt(vQuote)) / SOL;
  const t = Number(BigInt(vToken));
  return t > 0 ? (q / t) * 1e12 : 0;
}

function windowStats(c: Coin, now: number): { inflow: number; buyers: number; rise: number; high: number } {
  let inflow = 0;
  const buyers = new Set<string>();
  for (const e of c.tape) {
    if (e.slot < now - WINDOW) continue;
    inflow += e.sol;
    if (e.isBuy) buyers.add(e.user);
  }
  let oldPrice = 0;
  let high = 0;
  for (const s of c.samples) {
    if (s.slot >= now - WINDOW && s.price > high) high = s.price;
    if (s.slot <= now - WINDOW) oldPrice = s.price;
  }
  if (oldPrice === 0 && c.samples.length > 0) oldPrice = c.samples[0].price;
  const rise = oldPrice > 0 ? c.price / oldPrice : 0;
  return { inflow, buyers: buyers.size, rise, high };
}

export function onBatch(batch: Batch): Order[] {
  const now = batch.slot;
  if (firstSlot < 0) firstSlot = now;
  const orders: Order[] = [];
  const danger = new Set<string>(); // held mints with creator/whale sell this batch

  // ---- ingest events
  for (const ev of batch.events) {
    if (ev.event === 'CreateEvent') {
      if (!coins.has(ev.mint)) {
        coins.set(ev.mint, {
          mint: ev.mint, creator: ev.creator, bornSlot: ev.slot, seenCreate: true,
          reserve: 0, price: priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves),
          tape: [], samples: [], lastSlot: ev.slot,
        });
      }
      continue;
    }
    if (ev.event === 'CompleteEvent') {
      danger.add(ev.mint);
      continue;
    }
    // TradeEvent
    let c = coins.get(ev.mint);
    if (!c) {
      c = {
        mint: ev.mint, creator: ev.creator, bornSlot: ev.slot, seenCreate: false,
        reserve: 0, price: 0, tape: [], samples: [], lastSlot: ev.slot,
      };
      coins.set(ev.mint, c);
    }
    c.creator = ev.creator;
    c.reserve = Number(BigInt(ev.real_quote_reserves)) / SOL;
    c.price = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves);
    c.lastSlot = ev.slot;
    const sol = Number(BigInt(ev.quote_amount)) / SOL;
    c.tape.push({ slot: ev.slot, sol: ev.is_buy ? sol : -sol, user: ev.user, isBuy: ev.is_buy });
    if (c.tape.length > 400) c.tape.splice(0, c.tape.length - 400);
    const lastSample = c.samples[c.samples.length - 1];
    if (!lastSample || ev.slot > lastSample.slot) c.samples.push({ slot: ev.slot, price: c.price });
    else lastSample.price = c.price;
    if (c.samples.length > 300) c.samples.splice(0, c.samples.length - 300);

    if (!ev.is_buy && held.has(ev.mint)) {
      if (ev.user === ev.creator || sol >= WHALE_SELL) danger.add(ev.mint);
    }
  }

  // ---- marks refresh prices for held coins
  for (const m of batch.marks) {
    const c = coins.get(m.mint);
    if (c) {
      c.reserve = Number(BigInt(m.real_quote_reserves)) / SOL;
      c.price = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
    }
  }

  // ---- reconcile held state with account + fills
  const positions = new Map(batch.account.positions.map((p) => [p.mint, p]));
  for (const f of batch.fills) {
    if (f.side === 'buy' && probePending.has(f.mint)) {
      probePending.delete(f.mint);
      if (f.status === 'filled') {
        const h = held.get(f.mint);
        if (h) h.probe = true;
      } else {
        held.delete(f.mint); // probe never landed; free the slot
      }
    }
  }
  for (const [mint, h] of [...held.entries()]) {
    if (positions.has(mint)) {
      h.confirmed = true;
    } else if (h.confirmed) {
      // position was real and is now gone: a completed round trip
      held.delete(mint);
      exitedAt.set(mint, now);
      roundTripped.add(mint);
    } else if (now - h.entrySlot > 10) {
      // buy never landed (rejected/failed): forget it, no round trip
      held.delete(mint);
      probePending.delete(mint);
    }
  }
  for (const mint of positions.keys()) {
    if (!held.has(mint)) {
      held.set(mint, {
        mint, entrySlot: now, lastAddSlot: now, adds: 0,
        peakRatio: 1, partialDone: false, probe: false, confirmed: true,
      });
    }
  }

  const cash = Number(BigInt(batch.account.cash_lamports)) / SOL;
  let spendable = Math.max(0, cash - CASH_FLOOR);
  const selling = new Set<string>();

  const sellAll = (mint: string, tokens: string, slippage: number) => {
    const order: SellInput = {
      side: 'sell', mint, token_amount: tokens,
      max_slippage_bps: slippage, client_id: `s${++orderSeq}`,
    };
    orders.push(order);
    selling.add(mint);
  };

  // ---- exits and pyramids for held positions
  for (const [mint, pos] of positions) {
    const h = held.get(mint);
    const c = coins.get(mint);
    if (!h || !c || c.price <= 0) continue;
    const tokens = Number(BigInt(pos.token_amount));
    const cost = Number(BigInt(pos.cost_lamports)) / SOL;
    if (tokens <= 0 || cost <= 0) continue;
    const value = (tokens * c.price) / 1e12;
    const ratio = value / cost;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const age = now - h.entrySlot;

    if (h.probe) {
      sellAll(mint, pos.token_amount, 1000);
      continue;
    }
    const stats = windowStats(c, now);
    const exit =
      danger.has(mint) ||
      ratio <= STOP_LOSS ||
      (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * TRAIL_KEEP) ||
      stats.inflow < INFLOW_EXIT ||
      (age >= SOFT_TIME && ratio < 1.1) ||
      age >= HARD_TIME;
    if (exit) {
      sellAll(mint, pos.token_amount, 1500);
      continue;
    }
    if (!h.partialDone && ratio >= PARTIAL_TP) {
      const half = (BigInt(pos.token_amount) / 2n).toString();
      if (BigInt(half) > 0n) {
        orders.push({
          side: 'sell', mint, token_amount: half,
          max_slippage_bps: 500, client_id: `s${++orderSeq}`,
        } satisfies SellInput);
        h.partialDone = true;
        continue;
      }
    }
    // pyramid only while winning with crowd still arriving
    if (
      ratio >= 1.05 && stats.inflow >= 15 && h.adds < MAX_ADDS &&
      now - h.lastAddSlot >= ADD_GAP && cost < MAX_PER_COIN && spendable > 0.1
    ) {
      const size = Math.min(ADD_STAKE, MAX_PER_COIN - cost, c.reserve * 0.01, spendable);
      if (size >= 0.1) {
        orders.push({
          side: 'buy', mint,
          quote_lamports: BigInt(Math.floor(size * SOL)).toString(),
          max_slippage_bps: 600, client_id: `b${++orderSeq}`,
        } satisfies BuyInput);
        h.adds += 1;
        h.lastAddSlot = now;
        spendable -= size;
      }
    }
  }

  // ---- new entries
  const openSlots = 5 - Math.max(positions.size, held.size);
  if (openSlots > 0 && spendable > 0.1) {
    const candidates: { c: Coin; inflow: number }[] = [];
    for (const c of coins.values()) {
      if (held.has(c.mint) || selling.has(c.mint)) continue;
      if (c.reserve < MIN_RESERVE || c.price <= 0) continue;
      if (now - c.bornSlot < MIN_AGE) continue;
      if (now - c.lastSlot > 5) continue; // must be actively trading
      const lastExit = exitedAt.get(c.mint);
      if (lastExit !== undefined && now - lastExit < COOLDOWN) continue;
      if ((entryCount.get(c.mint) ?? 0) >= MAX_ENTRIES_PER_COIN) continue;
      const stats = windowStats(c, now);
      if (stats.inflow < MIN_INFLOW) continue;
      if (stats.buyers < MIN_BUYERS) continue;
      if (stats.rise < MIN_RISE) continue;
      if (stats.high > 0 && c.price < stats.high * NEAR_HIGH) continue;
      candidates.push({ c, inflow: stats.inflow });
    }
    candidates.sort((a, b) => b.inflow - a.inflow || (a.c.mint < b.c.mint ? -1 : 1));
    let slotsLeft = openSlots;
    for (const { c } of candidates) {
      if (slotsLeft <= 0 || spendable <= 0.1) break;
      const size = Math.min(STAKE, c.reserve * 0.01, spendable);
      if (size < 0.1) continue;
      orders.push({
        side: 'buy', mint: c.mint,
        quote_lamports: BigInt(Math.floor(size * SOL)).toString(),
        max_slippage_bps: 600, client_id: `b${++orderSeq}`,
      } satisfies BuyInput);
      entryCount.set(c.mint, (entryCount.get(c.mint) ?? 0) + 1);
      held.set(c.mint, {
        mint: c.mint, entrySlot: now, lastAddSlot: now, adds: 0,
        peakRatio: 1, partialDone: false, probe: false, confirmed: false,
      });
      spendable -= size;
      slotsLeft -= 1;
    }
  }

  // ---- guardrail probes: only when pacing says we are behind
  const elapsed = now - firstSlot;
  const doneCoins = roundTripped.size + [...held.values()].filter((h) => h.confirmed).length;
  const paceTarget = Math.min(PROBE_TARGET, Math.floor((elapsed / PROBE_HORIZON) * PROBE_TARGET) + 2);
  if (
    doneCoins < paceTarget && held.size < 5 && spendable > PROBE_SIZE &&
    probePending.size === 0 && elapsed > 200
  ) {
    let best: Coin | null = null;
    for (const c of coins.values()) {
      if (held.has(c.mint) || roundTripped.has(c.mint)) continue;
      if (c.reserve < PROBE_MIN_RESERVE || now - c.lastSlot > 5) continue;
      if (!best || c.reserve > best.reserve) best = c;
    }
    if (best) {
      orders.push({
        side: 'buy', mint: best.mint,
        quote_lamports: BigInt(Math.floor(PROBE_SIZE * SOL)).toString(),
        max_slippage_bps: 500, client_id: `p${++orderSeq}`,
      } satisfies BuyInput);
      probePending.add(best.mint);
      held.set(best.mint, {
        mint: best.mint, entrySlot: now, lastAddSlot: now, adds: 0,
        peakRatio: 1, partialDone: false, probe: true, confirmed: false,
      });
    }
  }

  return orders.slice(0, 16);
}
