// Ember Scout — a deterministic pump.fun paper-trading bot for the make.fun
// 6h sprint (agent-fun/replay/v2). Paper capital 10 SOL, at most 5 open
// positions, every buy capped by the harness at 1% of a curve's real SOL
// reserve, 2-slot latency, ~125 bps curve fees plus a priority fee per tx.
//
// Idea: pump.fun runners rarely go straight up. A coin that has already
// multiplied several times off its create price, pulled back into a dip, and
// is still pulling in fresh buy inflow from several distinct wallets has
// shown both demand and a second chance to enter. Ember Scout buys that dip
// small, pyramids only while price and inflow keep confirming, banks part of
// the position early, and cuts losers fast. The payoff shape is deliberately
// asymmetric: most trades lose a little, a caught runner pays for many.
//
// Guardrails are handled explicitly, not hoped for: paced 0.02 SOL probe
// round trips on liquid curves bank the 20-coin minimum early, total
// exposure and per-coin stake are capped well inside the 10 SOL bankroll,
// and a hard stop-loss plus creator-sell exit keep any single coin from
// threatening the 50% drawdown limit.
//
// Deterministic: no clock, no randomness, no file I/O. Decisions depend only
// on the event stream; ties break on mint address. Fast: only mints touched
// by the current batch are scored for entry, and open positions number <= 5.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- entry filters -------------------------------------------------------
const MIN_RESERVE_SOL = 6; // below this the 1% order cap is too small to matter
const MAX_RESERVE_SOL = 90; // near completion the curve is crowded and late
const MIN_MULTIPLE = 2.6; // peak price vs create price: proven demand
const MIN_DIP = 0.15; // pullback from peak: not chasing the top tick
const MAX_DIP = 0.38; // deeper than this is usually a rug in progress
const MIN_HELD_MULTIPLE = 1.6; // still well above create after the dip
const MIN_AGE_SLOTS = 30;
const MAX_AGE_SLOTS = 6000;
const MIN_INFLOW_8 = 0.6; // net SOL inflow over the last 8 slots
const MIN_BUYVOL_25 = 1.2; // gross buy SOL over the last 25 slots
const MAX_SELL_RATIO = 0.55; // sell volume / buy volume over 25 slots
const MIN_BUYERS_30 = 4; // distinct buyers over the last 30 slots
const MAX_TOP_BUYER = 0.65; // one wallet must not be the whole bid

// ---- sizing --------------------------------------------------------------
const INITIAL_STAKE_SOL = 0.12;
const MIN_ENTRY_SOL = 0.04;
const ADD_STAKE_SOL = 0.18;
const ADD_STEP = 0.05; // pyramid after each +5% leg with inflow confirming
const STAKE_CAP_SOL = 0.9;
const SURGE_CAP_SOL = 1.6; // exceptional inflow or deep reserves
const MAX_EXPOSURE_SOL = 5.5;
const MAX_MAIN_POSITIONS = 4; // 5th slot stays free for guardrail probes

// ---- exits ---------------------------------------------------------------
const STOP_LOSS = -0.12;
const BANK_AT = 0.18; // bank 35% here, then protect the rest
const BANK_FRACTION = 0.35;
const TRAIL_ARM = 0.6; // after +60% peak, trail 25% below the peak value
const TRAIL_GAP = 0.25;
const BLOWOFF_ARM = 2.5; // after +250% peak, trail wider: let it run
const BLOWOFF_GAP = 0.35;
const DEAD_SLOTS = 120; // underwater with no inflow: free the slot
const STALE_SLOTS = 200; // not up 6% by then: the dip thesis failed
const TIME_SLOTS = 1500; // hard time exit unless it is a real runner
const REENTRY_COOLDOWN = 90;
const MAX_ENTRIES_PER_COIN = 2;

// ---- guardrail probes ----------------------------------------------------
const PROBE_SOL = 0.02; // >= the 0.01 SOL round-trip minimum, with margin
const PROBE_TARGET = 24; // banked round trips aimed for (minimum is 20)
const PROBE_PACE_SLOTS = 700;
const PROBE_HOLD_SLOTS = 20;
const PROBE_MIN_RESERVE_SOL = 10;

interface TradeTick {
  slot: number;
  sol: number; // signed: buys positive, sells negative
  user: string;
  isBuy: boolean;
}

interface Coin {
  mint: string;
  creator: string | null;
  creatorSold: boolean;
  firstSlot: number;
  basePrice: number; // create price (or first seen price)
  peakPrice: number;
  lastPrice: number;
  ticks: TradeTick[];
  entries: number;
  cooldownUntil: number;
  blacklisted: boolean;
}

interface PositionMeta {
  mint: string;
  probe: boolean;
  entrySlot: number;
  stakeSol: number; // SOL committed by filled + pending buys we sent
  lastAddPrice: number;
  peakGain: number;
  banked: boolean;
  surge: boolean;
}

const coins = new Map<string, Coin>();
const metas = new Map<string, PositionMeta>();
const boughtBig = new Set<string>(); // filled buys >= 0.01 SOL
const roundTripped = new Set<string>(); // boughtBig coins with a filled sell
const pendingKind = new Map<string, { mint: string; kind: string }>();
let orderSeq = 0;
let firstSlot: number | null = null;
let lastProbeSlot = -PROBE_PACE_SLOTS;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: null,
      creatorSold: false,
      firstSlot: slot,
      basePrice: 0,
      peakPrice: 0,
      lastPrice: 0,
      ticks: [],
      entries: 0,
      cooldownUntil: 0,
      blacklisted: false,
    };
    coins.set(mint, c);
  }
  return c;
}

interface WindowStats {
  inflow8: number;
  buyVol25: number;
  sellVol25: number;
  buyers30: number;
  topBuyerShare: number;
}

function windowStats(c: Coin, slot: number): WindowStats {
  let inflow8 = 0;
  let buyVol25 = 0;
  let sellVol25 = 0;
  const buyerVol = new Map<string, number>();
  for (const t of c.ticks) {
    const age = slot - t.slot;
    if (age > 30) continue;
    if (age <= 8) inflow8 += t.sol;
    if (age <= 25) {
      if (t.isBuy) buyVol25 += t.sol;
      else sellVol25 -= t.sol;
    }
    if (t.isBuy) buyerVol.set(t.user, (buyerVol.get(t.user) ?? 0) + t.sol);
  }
  let top = 0;
  let total = 0;
  for (const v of buyerVol.values()) {
    total += v;
    if (v > top) top = v;
  }
  return {
    inflow8,
    buyVol25,
    sellVol25,
    buyers30: buyerVol.size,
    topBuyerShare: total > 0 ? top / total : 1,
  };
}

/** Estimated SOL received for selling `tokens` into the curve, fees included. */
function sellValueSol(vq: bigint, vt: bigint, tokens: bigint): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  const out = (Number(vq) / SOL) * (Number(tokens) / (Number(vt) + Number(tokens)));
  return out * 0.9875; // ~125 bps curve fees
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Fold fills into bookkeeping first: round trips, banked flags, exits.
    for (const f of batch.fills) {
      const kind = pendingKind.get(f.client_id);
      pendingKind.delete(f.client_id);
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * SOL) boughtBig.add(f.mint);
      if (f.side === 'sell' && boughtBig.has(f.mint)) roundTripped.add(f.mint);
      const meta = metas.get(f.mint);
      if (meta && kind?.kind === 'bank') meta.banked = true;
    }
    // Drop metas for positions that are fully closed and have nothing pending.
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    for (const mint of [...metas.keys()]) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) metas.delete(mint);
    }

    // Update per-coin state from this batch's events.
    for (const e of batch.events) {
      touched.add(e.mint);
      const c = coinFor(e.mint, e.slot);
      if (e.event === 'CreateEvent') {
        c.creator = e.creator;
        c.firstSlot = e.slot;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) {
          c.basePrice = p;
          c.peakPrice = p;
          c.lastPrice = p;
        }
      } else if (e.event === 'TradeEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) {
          if (c.basePrice === 0) c.basePrice = p;
          c.lastPrice = p;
          if (p > c.peakPrice) c.peakPrice = p;
        }
        if (c.creator === null) c.creator = e.creator;
        const sol = Number(e.quote_amount) / SOL;
        c.ticks.push({ slot: e.slot, sol: e.is_buy ? sol : -sol, user: e.user, isBuy: e.is_buy });
        if (!e.is_buy && c.creator !== null && e.user === c.creator) c.creatorSold = true;
      }
    }
    // Prune old ticks on touched coins so window scans stay cheap.
    for (const mint of touched) {
      const c = coins.get(mint);
      if (c && c.ticks.length > 0 && slot - c.ticks[0].slot > 40) {
        c.ticks = c.ticks.filter((t) => slot - t.slot <= 40);
      }
    }

    const txFee = Number(state.txFeeLamports()) / SOL;
    let freeCash = Number(state.freeCashLamports()) / SOL;
    let committed = state.committedPositionCount();
    const acted = new Set<string>(); // one order per mint per batch

    const send = (o: OrderInput, kind: string) => {
      const id = `e${++orderSeq}`;
      orders.push({ ...o, client_id: id });
      pendingKind.set(id, { mint: o.mint, kind });
      acted.add(o.mint);
      freeCash -= txFee;
    };

    // ---- exits and pyramids on open positions ---------------------------
    let exposure = 0;
    for (const meta of metas.values()) if (!meta.probe) exposure += meta.stakeSol;

    for (const [mint, holding] of state.positions) {
      if (orders.length >= 16 || acted.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const c = coins.get(mint);
      if (!curve || curve.complete || !c) continue;
      let meta = metas.get(mint);
      if (!meta) {
        meta = {
          mint, probe: false, entrySlot: slot, stakeSol: Number(holding.cost_lamports) / SOL,
          lastAddPrice: c.lastPrice, peakGain: 0, banked: false, surge: false,
        };
        metas.set(mint, meta);
      }
      const cost = Number(holding.cost_lamports) / SOL;
      if (cost <= 0) continue;
      const value = sellValueSol(curve.virtual_quote_reserves, curve.virtual_token_reserves, holding.token_amount);
      const gain = value / cost - 1;
      if (gain > meta.peakGain) meta.peakGain = gain;
      const held = slot - meta.entrySlot;
      const stats = windowStats(c, slot);

      const sellAll = (kind: string, blacklist: boolean) => {
        send(
          { side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 },
          kind,
        );
        if (blacklist) {
          c.blacklisted = true;
        } else {
          c.cooldownUntil = slot + REENTRY_COOLDOWN;
        }
      };

      if (meta.probe) {
        if (gain >= 0.3) {
          meta.probe = false; // a probe that moons becomes a main position
          meta.banked = false;
        } else if (held >= PROBE_HOLD_SLOTS || gain <= -0.08 || gain >= 0.08) {
          sellAll('probe-exit', false);
          continue;
        } else {
          continue;
        }
      }

      if (c.creatorSold) { sellAll('creator-exit', true); continue; }
      if (gain <= STOP_LOSS) { sellAll('stop', true); continue; }
      if (meta.peakGain >= BLOWOFF_ARM && gain <= (1 + meta.peakGain) * (1 - BLOWOFF_GAP) - 1) {
        sellAll('blowoff-trail', false); continue;
      }
      if (meta.banked && meta.peakGain >= TRAIL_ARM && gain <= (1 + meta.peakGain) * (1 - TRAIL_GAP) - 1) {
        sellAll('trail', false); continue;
      }
      if (meta.banked && gain <= 0) { sellAll('breakeven', false); continue; }
      if (!meta.banked && gain >= BANK_AT) {
        const part = (holding.token_amount * BigInt(Math.round(BANK_FRACTION * 1000))) / 1000n;
        if (part > 0n) {
          send({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 }, 'bank');
          continue;
        }
      }
      if (held >= DEAD_SLOTS && gain < -0.03 && stats.inflow8 <= 0) { sellAll('dead', false); continue; }
      if (held >= STALE_SLOTS && gain < 0.06) { sellAll('stale', false); continue; }
      if (held >= TIME_SLOTS && gain < 0.4) { sellAll('time', false); continue; }

      // Pyramid: price stepped up again and fresh inflow still confirms.
      const cap = meta.surge ? SURGE_CAP_SOL : STAKE_CAP_SOL;
      if (
        meta.stakeSol < cap &&
        exposure < MAX_EXPOSURE_SOL &&
        c.lastPrice >= meta.lastAddPrice * (1 + ADD_STEP) &&
        stats.inflow8 > 0 &&
        !c.creatorSold
      ) {
        const maxBuy = Number(state.maxBuyLamports(mint)) / SOL;
        const amount = Math.min(ADD_STAKE_SOL, cap - meta.stakeSol, maxBuy, freeCash - 0.5);
        if (amount >= 0.03) {
          send(
            { side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * SOL)), max_slippage_bps: 2000 },
            'add',
          );
          meta.stakeSol += amount;
          exposure += amount;
          meta.lastAddPrice = c.lastPrice;
          freeCash -= amount;
        }
      }
    }

    // ---- guardrail probe --------------------------------------------------
    const probesInFlight = [...metas.values()].filter((m) => m.probe).length;
    if (
      roundTripped.size + probesInFlight < PROBE_TARGET &&
      slot - lastProbeSlot >= PROBE_PACE_SLOTS &&
      committed < state.hello.caps.max_open_positions &&
      orders.length < 16
    ) {
      let best: { mint: string; reserve: number } | null = null;
      for (const mint of touched) {
        if (acted.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
        if (roundTripped.has(mint) || boughtBig.has(mint)) continue;
        const curve = state.curves.get(mint);
        const c = coins.get(mint);
        if (!curve || curve.complete || !c || c.creatorSold) continue;
        const reserve = Number(curve.real_quote_reserves) / SOL;
        if (reserve < PROBE_MIN_RESERVE_SOL) continue;
        if (windowStats(c, slot).inflow8 < -0.2) continue; // not into a dump
        if (!best || reserve > best.reserve || (reserve === best.reserve && mint < best.mint)) {
          best = { mint, reserve };
        }
      }
      if (best && freeCash > PROBE_SOL + 0.5) {
        send(
          { side: 'buy', mint: best.mint, quote_lamports: BigInt(Math.floor(PROBE_SOL * SOL)), max_slippage_bps: 3000 },
          'probe',
        );
        metas.set(best.mint, {
          mint: best.mint, probe: true, entrySlot: slot, stakeSol: PROBE_SOL,
          lastAddPrice: coins.get(best.mint)?.lastPrice ?? 0, peakGain: 0, banked: false, surge: false,
        });
        lastProbeSlot = slot;
        committed += 1;
        freeCash -= PROBE_SOL;
      }
    }

    // ---- fresh entries ----------------------------------------------------
    const mainCount = [...metas.values()].filter((m) => !m.probe).length;
    let mainSlots = Math.min(MAX_MAIN_POSITIONS, state.hello.caps.max_open_positions) - mainCount;
    if (mainSlots > 0 && exposure < MAX_EXPOSURE_SOL && orders.length < 16) {
      interface Candidate { mint: string; score: number; reserve: number; inflow8: number }
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        if (acted.has(mint) || pendingMints.has(mint) || state.positions.has(mint) || metas.has(mint)) continue;
        const curve = state.curves.get(mint);
        const c = coins.get(mint);
        if (!curve || curve.complete || !c) continue;
        if (c.blacklisted || c.creatorSold || c.entries >= MAX_ENTRIES_PER_COIN) continue;
        if (slot < c.cooldownUntil) continue;
        const age = slot - c.firstSlot;
        if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
        const reserve = Number(curve.real_quote_reserves) / SOL;
        if (reserve < MIN_RESERVE_SOL || reserve > MAX_RESERVE_SOL) continue;
        if (c.basePrice <= 0 || c.peakPrice <= 0 || c.lastPrice <= 0) continue;
        if (c.peakPrice / c.basePrice < MIN_MULTIPLE) continue;
        const dip = 1 - c.lastPrice / c.peakPrice;
        if (dip < MIN_DIP || dip > MAX_DIP) continue;
        if (c.lastPrice / c.basePrice < MIN_HELD_MULTIPLE) continue;
        const s = windowStats(c, slot);
        if (s.inflow8 < MIN_INFLOW_8) continue;
        if (s.buyVol25 < MIN_BUYVOL_25) continue;
        if (s.buyVol25 > 0 && s.sellVol25 / s.buyVol25 > MAX_SELL_RATIO) continue;
        if (s.buyers30 < MIN_BUYERS_30) continue;
        if (s.topBuyerShare > MAX_TOP_BUYER) continue;
        const score = s.inflow8 / reserve + s.buyers30 * 0.01 - Math.abs(dip - 0.25);
        candidates.push({ mint, score, reserve, inflow8: s.inflow8 });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (mainSlots <= 0 || orders.length >= 16) break;
        if (committed >= state.hello.caps.max_open_positions) break;
        const maxBuy = Number(state.maxBuyLamports(cand.mint)) / SOL;
        const amount = Math.min(INITIAL_STAKE_SOL, maxBuy, freeCash - 0.5);
        if (amount < MIN_ENTRY_SOL) continue;
        const c = coins.get(cand.mint);
        if (!c) continue;
        send(
          { side: 'buy', mint: cand.mint, quote_lamports: BigInt(Math.floor(amount * SOL)), max_slippage_bps: 2000 },
          'entry',
        );
        c.entries += 1;
        metas.set(cand.mint, {
          mint: cand.mint, probe: false, entrySlot: slot, stakeSol: amount,
          lastAddPrice: c.lastPrice, peakGain: 0, banked: false,
          surge: cand.inflow8 >= 4 || cand.reserve >= 30,
        });
        mainSlots -= 1;
        committed += 1;
        exposure += amount;
        freeCash -= amount;
      }
    }

    return orders;
  },
});
