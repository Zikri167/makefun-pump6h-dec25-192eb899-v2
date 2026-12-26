// Concentrated inflow sprint for the pump.fun bonding-curve replay.
//
// Idea: only young-but-not-new curves whose recent tape shows broad, accelerating
// net SOL inflow get capital. Entries start with a meaningful first clip and add
// in steps while price and inflow keep confirming, up to a per-position budget
// that is large relative to the 10 SOL paper bankroll, with at most a handful of
// main positions so winners matter. Exits bank part of a strong move, then let
// the remainder run under a trailing stop; losers are cut on a hard stop, on
// inflow reversal, or on a time limit. Tiny paced probes on liquid curves keep
// the round-trip guardrail (20 coins) covered even in a quiet final window.
//
// Deterministic: decisions depend only on the batch stream; no clock reads of
// the host, no randomness, no network, no environment.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  window: number;          // entry lookback, slots
  minNetSol: number;       // net inflow over window
  minNetShareRq: number;   // net inflow as share of real quote reserves
  minBuys: number;
  minBuyers: number;
  maxSellShare: number;    // sell SOL / (buy+sell SOL) ceiling
  minUp: number;           // price rise over window, lower bound
  maxUp: number;           // price rise over window, upper bound
  accel: number;           // newer-half net >= accel * older-half net
  nearHigh: number;        // last price >= nearHigh * window high
  maxBuyerShare: number;   // largest buyer share of buy SOL
  minRqSol: number;
  maxRqSol: number;
  minAge: number;          // slots since create
  maxAge: number;          // slots since create, 0 = no cap
  stakeSol: number;        // total budget per main position
  firstSol: number;        // first clip
  addSol: number;          // each add clip
  addStep: number;         // price must be this far above last clip price
  addIfUp: number;         // value >= cost*(1+addIfUp) to add
  addNetSol: number;       // window net inflow needed to add
  maxMain: number;
  maxExposureSol: number;
  stopLoss: number;        // value < cost*(1-stopLoss) exits
  partialGain: number;     // value >= cost*(1+partialGain) banks partialFrac once; 0=off
  partialFrac: number;
  trailArm: number;        // trailing arms at value >= cost*(1+trailArm)
  trail: number;           // exit when value < peak*(1-trail)
  fadeWindow: number;
  fadeNetSol: number;      // exit when short-window net < -fadeNetSol (large = off)
  maxHold: number;         // slots
  holdIfUp: number;        // time exit skipped while value >= cost*(1+holdIfUp)
  cooldown: number;
  maxEntries: number;
  haltLossSol: number;     // stop opening mains after this much marked loss; 0=off
  rideRqSol: number;       // at/above this real reserves, trail/fade/time exits pause (completion near)
  takeProfit: number;      // full exit at value >= cost*(1+takeProfit); 0=off
  partial2Gain: number;    // second banking level; 0=off
  partial2Frac: number;
  minCumNetSol: number;    // cumulative net inflow since create must reach this
  maxNearHigh: number;     // last price at most this share of window high (dip entries)
  addSignal: number;       // 1 = adds require the full entry signal again
  buySlipBps: number;
  targetCoins: number;     // probe pacing targets
  paceSecs: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 20,
  minNetSol: 5,
  minNetShareRq: 0.15,
  minBuys: 6,
  minBuyers: 5,
  maxSellShare: 1,
  minUp: 0.3,
  maxUp: 0.6,
  accel: 0.5,
  nearHigh: 0.96,
  maxBuyerShare: 1,
  minRqSol: 4,
  maxRqSol: 60,
  minAge: 0,
  maxAge: 600,
  stakeSol: 4.5,
  firstSol: 2,
  addSol: 5,
  addStep: -1,
  addIfUp: 0,
  addNetSol: -100,
  maxMain: 2,
  maxExposureSol: 4.5,
  stopLoss: 0.12,
  partialGain: 0.55,
  partialFrac: 0.95,
  trailArm: 0.05,
  trail: 0.7,
  fadeWindow: 25,
  fadeNetSol: 1000,
  maxHold: 1000,
  holdIfUp: 1000,
  cooldown: 160,
  maxEntries: 2,
  haltLossSol: 0,
  rideRqSol: 1000,
  takeProfit: 0,
  partial2Gain: 0,
  partial2Frac: 0.5,
  minCumNetSol: -100,
  maxNearHigh: 2,
  addSignal: 0,
  buySlipBps: 500,
  targetCoins: 40,
  paceSecs: 10800,
  probeSol: 0.02,
};

const LAM = 1e9;
const CURVE_FEE = 0.0125;

interface Tick { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Tape { born: number | null; ticks: Tick[]; tries: number; lastExit: number; cumNet: number }
interface Pos {
  opened: number;
  spent: number;
  peakRatio: number;
  lastClipPrice: number;
  lastValue: number;
  banked: boolean;
  banked2: boolean;
  leaving: boolean;
  filled: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Pos>();
  const probes = new Set<Pubkey>();
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let cashFlow = 0; // own filled buys negative, sells positive (SOL, approx)
  const keep = Math.max(p.window, p.fadeWindow) + 8;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (!t) { t = { born: null, ticks: [], tries: 0, lastExit: -1e12, cumNet: 0 }; tapes.set(mint, t); }
    return t;
  };

  const netFlow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.ticks.length - 1; i >= 0; i--) {
      const k = t.ticks[i]!;
      if (k.slot <= now - w) break;
      net += k.buy ? k.sol : -k.sol;
    }
    return net;
  };

  const signal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.born === null) return false;
    const age = now - t.born;
    if (age < p.minAge) return false;
    if (p.maxAge > 0 && age > p.maxAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0, sellSol = 0, buys = 0, netOld = 0, netNew = 0;
    let startPrice = -1, high = 0, last = 0;
    const byUser = new Map<string, number>();
    for (const k of t.ticks) {
      if (k.slot <= from) { startPrice = k.price; continue; }
      if (startPrice < 0) startPrice = k.price;
      const signed = k.buy ? k.sol : -k.sol;
      if (k.slot <= mid) netOld += signed; else netNew += signed;
      if (k.buy) { buySol += k.sol; buys++; byUser.set(k.user, (byUser.get(k.user) ?? 0) + k.sol); }
      else sellSol += k.sol;
      if (k.price > high) high = k.price;
      last = k.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    const net = buySol - sellSol;
    if (net < p.minNetSol) return false;
    if (net < p.minNetShareRq * rqSol) return false;
    if (buySol + sellSol > 0 && sellSol / (buySol + sellSol) > p.maxSellShare) return false;
    if (startPrice <= 0 || last <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minUp || up > p.maxUp) return false;
    if (last < high * p.nearHigh) return false;
    if (last > high * p.maxNearHigh) return false;
    if (t.cumNet < p.minCumNetSol) return false;
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myCoins.add(f.mint);
          const q = Number(f.quote_lamports) / LAM;
          cashFlow += f.side === 'sell' ? q : -q;
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') tapeOf(e.mint).born = e.slot;
        else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.ticks.push({
            slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / LAM, user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          t.cumNet += e.is_buy ? Number(e.sol_amount) / LAM : -Number(e.sol_amount) / LAM;
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.ticks.length && t.ticks[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.ticks.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pending = new Set<Pubkey>();
      const pendingSell = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pending.add(po.order.mint);
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAM;

      const valueOf = (mint: Pubkey): { value: number; cost: number; rqSol: number } | null => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos || !curve || curve.complete) return null;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAM) * (1 - CURVE_FEE) - tx;
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAM;
        return { value, cost: Number(pos.cost_lamports) / LAM, rqSol };
      };

      // Exits and partial banking first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (!pos) {
          if (!pending.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now; else t.tries--;
          }
          continue;
        }
        h.filled = true;
        const vc = valueOf(mint);
        if (!vc) continue;
        const { value, cost } = vc;
        h.lastValue = value;
        const ratio = cost > 0 ? value / cost : 0;
        if (ratio > h.peakRatio) h.peakRatio = ratio;
        const t = tapeOf(mint);
        let exit = h.leaving;
        const riding = vc.rqSol >= p.rideRqSol;
        if (!exit && p.takeProfit > 0 && ratio >= 1 + p.takeProfit) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && !riding && h.peakRatio >= 1 + p.trailArm && ratio < h.peakRatio * (1 - p.trail)) exit = true;
        if (!exit && !riding && netFlow(t, now, p.fadeWindow) < -p.fadeNetSol && ratio < 1.05) exit = true;
        if (!exit && !riding && now - h.opened > p.maxHold && ratio < 1 + p.holdIfUp) exit = true;
        if (exit) {
          h.leaving = true;
          if (pendingSell.has(mint) || orders.length >= cap) continue;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          continue;
        }
        if (p.partialGain > 0 && !h.banked && ratio >= 1 + p.partialGain && !pending.has(mint) && orders.length < cap) {
          const part = (pos.token_amount * BigInt(Math.round(p.partialFrac * 1000))) / 1000n;
          if (part > 0n && part < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            h.banked = true;
            h.peakRatio = ratio;
          }
        } else if (p.partial2Gain > 0 && h.banked && !h.banked2 && ratio >= 1 + p.partial2Gain && !pending.has(mint) && orders.length < cap) {
          const part = (pos.token_amount * BigInt(Math.round(p.partial2Frac * 1000))) / 1000n;
          if (part > 0n && part < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            h.banked2 = true;
            h.peakRatio = ratio;
          }
        }
      }

      // Probes: sell as soon as the buy lands.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos) { if (!pending.has(mint)) probes.delete(mint); continue; }
        if (!curve || curve.complete || pending.has(mint) || orders.length >= cap) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAM;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      let marked = cashFlow;
      for (const [mint, h] of held) {
        exposure += h.spent;
        marked += h.lastValue;
      }
      const halted = p.haltLossSol > 0 && marked < -p.haltLossSol;
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || pending.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAM;
        let want: number;
        if (!h) {
          if (halted || slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.tries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!signal(t, now, rqSol)) continue;
          want = Math.min(p.firstSol, p.stakeSol);
        } else {
          if (h.leaving || !h.filled || h.spent >= p.stakeSol - 0.01) continue;
          const pos = state.positions.get(mint);
          if (!pos) continue;
          if (price < h.lastClipPrice * (1 + p.addStep)) continue;
          if (h.lastValue < (Number(pos.cost_lamports) / LAM) * (1 + p.addIfUp)) continue;
          if (netFlow(t, now, p.window) < p.addNetSol) continue;
          if (p.addSignal > 0 && !signal(t, now, rqSol)) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.spent);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAM;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < 0.01) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAM)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (!h) {
          held.set(mint, { opened: now, spent: amount, peakRatio: 0, lastClipPrice: price, lastValue: 0, banked: false, banked2: false, leaving: false, filled: false });
          t.tries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.spent += amount;
          h.lastClipPrice = price;
        }
      }

      // Guardrail probe pacing.
      if (probes.size < 1 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (myCoins.size < Math.ceil(p.targetCoins * pace)) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= 1) break;
            if (held.has(mint) || probes.has(mint) || pending.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (!curve || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAM < minRq * 2) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAM)), max_slippage_bps: p.buySlipBps });
            probes.add(mint);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
