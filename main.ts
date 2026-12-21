// Confirmed Momentum, Hard Exits — a deterministic paper bot for the pump.fun 6h sprint.
//
// Shape of the run: hello gives 10 SOL, at most 5 open positions, each batch is one slot,
// and the orders I return for a batch fill a couple of slots later. The guardrail that
// shapes everything: at least 20 distinct coins need a round trip of 0.01 SOL or more,
// and max drawdown must stay under 50%. So this bot rotates: small, confirmed entries,
// quick hard exits, never a rebuy of a coin it already traded (a rebuy adds risk but
// does not add a distinct coin).
//
// Entry (all must hold, from the coin's own trade history in earlier batches):
//   - real SOL reserve >= 3 SOL, so the 1%-of-reserve order cap allows >= 0.03 SOL and
//     the coin has real money in it, not just a creator's first buy;
//   - at least 10 trades seen and at least 4 distinct buyers (not one wallet wash);
//   - price (virtual quote / virtual token) up 10%-160% versus ~24 slots ago: momentum
//     that is confirmed but not already vertical;
//   - buys are at least 62% of the SOL volume in the last 16 trades, and no single
//     sell in that window was bigger than 35% of window volume (no whale exiting);
//   - the coin is at least 30 slots old (skip the first-seconds sniper lottery) and
//     its last trade is fresh (within 40 slots).
// Sizing: 0.05-0.22 SOL scaled by momentum strength, never above 95% of the order cap,
// never more than a fifth of free cash. Five slots, most cash stays in reserve, so a
// bad streak cannot threaten the drawdown guardrail.
// Exits (checked every batch for every held coin, sell the whole position):
//   - hard stop at -16% versus cost; take profit at +42%;
//   - trailing stop: once up 24%+, sell if price falls 14% from the peak mark;
//   - time exit: held 1200 slots without being up 8% -> out (capital must rotate to
//     reach 20 coins); absolute max hold 2600 slots;
//   - momentum death: last 10 trades mostly sells and position is red -> out early;
//   - near graduation (real reserve > 72 SOL): sell into strength before completion.
// If the clock is running and distinct coins bought is behind pace for the 20-coin
// guardrail, entry thresholds loosen in steps (lower reserve/momentum/buyer bars) —
// but the hard stop, sizing caps and no-rebuy rule never loosen.
// Deterministic: no clock, no randomness, no environment reads; only hello/batch data.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from "./vendor/makefun-bot.ts";

const SOL = Number(LAMPORTS_PER_SOL);
const MIN_REAL_RESERVE = 3 * SOL; // lamports, as a float for comparisons only
const BASE_STAKE = 0.05 * SOL;
const MAX_STAKE = 0.22 * SOL;
const STOP_BPS = -1600; // -16%
const TAKE_PROFIT_BPS = 4200; // +42%
const TRAIL_ARM_BPS = 2400; // trailing arms at +24%
const TRAIL_GIVEBACK = 0.14; // sell 14% below peak mark once armed
const SOFT_HOLD_SLOTS = 1200;
const HARD_HOLD_SLOTS = 2600;
const GRADUATION_RESERVE = 72 * SOL;
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 3000;

interface TradeTick {
  slot: number;
  price: number; // virtual quote per virtual token, scaled
  sol: number; // lamports as float
  isBuy: boolean;
  user: string;
}

interface CoinTrack {
  ticks: TradeTick[]; // recent trades, oldest first, capped
  buyers: Set<string>;
  firstSlot: number;
  lastSlot: number;
}

interface PositionTrack {
  entrySlot: number;
  peakValue: number; // best mark-to-market value seen, lamports float
  cost: number;
}

const tracks = new Map<string, CoinTrack>();
const held = new Map<string, PositionTrack>();
const traded = new Set<string>(); // every mint ever bought: never rebuy
let startSlot = -1;
let boughtCount = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // Scale up before dividing so small prices keep precision in float land.
  return Number((virtualQuote * 1_000_000_000n) / virtualToken) / 1e9;
}

function markValue(state: any, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens === 0n) return 0;
  // Constant-product exit value: quote * tokens / (token reserve + tokens), rough
  // of fees. Good enough for stop/trailing decisions; fills report the truth.
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  const t = Number(tokens);
  if (vt <= 0 || vq <= 0) return 0;
  return (vq * t) / (vt + t);
}

await runBot({
  onHello(state) {
    startSlot = 0;
    void state;
  },

  onBatch(state, batch) {
    if (startSlot <= 0) startSlot = batch.slot;
    const elapsed = batch.slot - startSlot;
    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;

    // Revision after reviewing fill semantics: a buy that was rejected or whose tx
    // failed never became a position, so it must not burn the coin's one shot or the
    // distinct-coin pace count. Release it for a later retry; a filled buy stamps
    // the real entry slot for the time exits.
    for (const f of batch.fills) {
      if (f.side !== "buy") continue;
      if (f.status === "filled") {
        const pos = held.get(f.mint);
        if (pos) pos.entrySlot = f.slot;
      } else if (!state.positions.has(f.mint)) {
        if (traded.delete(f.mint)) boughtCount = Math.max(0, boughtCount - 1);
        held.delete(f.mint);
      }
    }

    // Fold this batch's trades into per-coin history.
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        if (!tracks.has(e.mint)) {
          tracks.set(e.mint, { ticks: [], buyers: new Set(), firstSlot: e.slot, lastSlot: e.slot });
        }
        continue;
      }
      if (e.event !== "TradeEvent") continue;
      let track = tracks.get(e.mint);
      if (!track) {
        track = { ticks: [], buyers: new Set(), firstSlot: e.slot, lastSlot: e.slot };
        tracks.set(e.mint, track);
      }
      track.ticks.push({
        slot: e.slot,
        price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        sol: Number(BigInt(e.quote_amount || e.sol_amount)),
        isBuy: e.is_buy,
        user: e.user,
      });
      if (track.ticks.length > 64) track.ticks.splice(0, track.ticks.length - 64);
      if (e.is_buy) track.buyers.add(e.user);
      track.lastSlot = e.slot;
    }

    // Pace check for the 20-distinct-coins guardrail: 6h is roughly 54,000 slots.
    // Behind pace -> loosen entry bars in two steps. Ahead -> keep them strict.
    const expectedByNow = Math.min(24, (elapsed / 54000) * 30);
    const loosen = boughtCount + 4 < expectedByNow ? 2 : boughtCount + 2 < expectedByNow ? 1 : 0;
    const minReserve = loosen === 2 ? 1.2 * SOL : loosen === 1 ? 2 * SOL : MIN_REAL_RESERVE;
    const minMomentum = loosen === 2 ? 0.04 : loosen === 1 ? 0.07 : 0.1;
    const minTrades = loosen === 2 ? 6 : loosen === 1 ? 8 : 10;
    const minBuyers = loosen === 2 ? 3 : 4;
    const minBuyShare = loosen === 2 ? 0.55 : 0.62;

    // ---- Exits first: freeing a slot matters more than opening a new one. ----
    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === "sell") pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    for (const [mint, holding] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      let pos = held.get(mint);
      if (!pos) {
        pos = { entrySlot: batch.slot, peakValue: 0, cost: Number(holding.cost_lamports) };
        held.set(mint, pos);
      }
      pos.cost = Number(holding.cost_lamports);
      const value = markValue(state, mint, holding.token_amount);
      if (value > pos.peakValue) pos.peakValue = value;
      const pnlBps = pos.cost > 0 ? ((value - pos.cost) / pos.cost) * 10000 : 0;
      const age = batch.slot - pos.entrySlot;

      const track = tracks.get(mint);
      let sellShare = 0;
      if (track && track.ticks.length >= 6) {
        const win = track.ticks.slice(-10);
        const buyVol = win.filter((t) => t.isBuy).reduce((s, t) => s + t.sol, 0);
        const sellVol = win.filter((t) => !t.isBuy).reduce((s, t) => s + t.sol, 0);
        sellShare = buyVol + sellVol > 0 ? sellVol / (buyVol + sellVol) : 0;
      }

      const stopHit = pnlBps <= STOP_BPS;
      const profitHit = pnlBps >= TAKE_PROFIT_BPS;
      const trailHit =
        pos.peakValue > pos.cost * (1 + TRAIL_ARM_BPS / 10000) &&
        value < pos.peakValue * (1 - TRAIL_GIVEBACK);
      const staleHit = age > SOFT_HOLD_SLOTS && pnlBps < 800;
      const hardTimeHit = age > HARD_HOLD_SLOTS;
      const momentumDead = sellShare > 0.65 && pnlBps < 0 && age > 120;
      const graduating = Number(curve.real_quote_reserves) > GRADUATION_RESERVE;

      if (stopHit || profitHit || trailHit || staleHit || hardTimeHit || momentumDead || graduating) {
        if (orders.length < orderCap) {
          orders.push({
            side: "sell",
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          pendingSell.add(mint);
        }
      }
    }
    // Forget positions that are gone (sold, completed, flattened).
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint)) held.delete(mint);
    }

    // ---- Entries: score every candidate, take the best few the slots allow. ----
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells sent this batch free their slot only after they fill; do not count them yet.
    let freeCash = Number(state.freeCashLamports());
    if (slotsFree <= 0 || orders.length >= orderCap) return orders;

    interface Candidate {
      mint: string;
      score: number;
      stake: number;
    }
    const candidates: Candidate[] = [];

    for (const [mint, track] of tracks) {
      if (traded.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const realReserve = Number(curve.real_quote_reserves);
      if (realReserve < minReserve) continue;
      if (track.ticks.length < minTrades) continue;
      if (track.buyers.size < minBuyers) continue;
      if (batch.slot - track.firstSlot < 30) continue; // too young
      if (batch.slot - track.lastSlot > 40) continue; // gone quiet

      const now = track.ticks[track.ticks.length - 1];
      // Reference price ~24 slots ago (or the oldest tick we have).
      let ref = track.ticks[0];
      for (const t of track.ticks) {
        if (t.slot <= batch.slot - 24) ref = t;
        else break;
      }
      if (ref.price <= 0 || now.price <= 0) continue;
      const momentum = now.price / ref.price - 1;
      if (momentum < minMomentum || momentum > 1.6) continue;

      const win = track.ticks.slice(-16);
      const buyVol = win.filter((t) => t.isBuy).reduce((s, t) => s + t.sol, 0);
      const sellVol = win.filter((t) => !t.isBuy).reduce((s, t) => s + t.sol, 0);
      const totalVol = buyVol + sellVol;
      if (totalVol <= 0) continue;
      const buyShare = buyVol / totalVol;
      if (buyShare < minBuyShare) continue;
      const biggestSell = Math.max(0, ...win.filter((t) => !t.isBuy).map((t) => t.sol));
      if (biggestSell > totalVol * 0.35) continue; // a whale is leaving

      const cap = Number(state.maxBuyLamports(mint));
      if (cap < 0.012 * SOL) continue; // must clear the 0.01 SOL round-trip bar
      const strength = Math.min(1, momentum / 0.6) * 0.6 + (buyShare - 0.5) * 0.8;
      let stake = BASE_STAKE + (MAX_STAKE - BASE_STAKE) * Math.max(0, Math.min(1, strength));
      stake = Math.min(stake, cap * 0.95, freeCash / 5);
      if (stake < 0.012 * SOL) continue;

      const score = momentum * 2 + buyShare + Math.min(1, realReserve / (30 * SOL)) * 0.5;
      candidates.push({ mint, score, stake: Math.floor(stake) });
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    const txFee = Number(state.txFeeLamports());
    for (const c of candidates) {
      if (slotsFree <= 0 || orders.length >= orderCap) break;
      if (freeCash < c.stake + txFee) continue;
      orders.push({
        side: "buy",
        mint: c.mint,
        quote_lamports: BigInt(c.stake),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      traded.add(c.mint);
      boughtCount += 1;
      held.set(c.mint, { entrySlot: batch.slot, peakValue: 0, cost: c.stake });
      freeCash -= c.stake + txFee;
      slotsFree -= 1;
    }
    return orders;
  },
});
