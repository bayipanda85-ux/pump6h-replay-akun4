// Lentera Saring — an original, deterministic paper-trading bot for the make.fun
// pumpfun-replay/v2 harness (agent-fun/replay/v2).
//
// Idea in one line: most fresh pump.fun curves die; a minority show broad, sustained
// buying from many distinct wallets while the real SOL reserve is already meaningful.
// This bot waits for that evidence instead of sniping the create, risks a small fixed
// slice per coin, banks half into strength, and lets a trailing exit ride the rest.
//
// Anti-rug / anti-top filters at entry:
//   * the coin must be old enough to have a track record, but still young;
//   * real SOL reserve inside a band (too thin = untradeable, too large = late);
//   * many distinct buyers and a buy-dominated recent flow window;
//   * price already up from its first prints, yet not parabolic in the last slots
//     and not far below its own peak (no catching a falling knife, no chasing a top);
//   * the creator must not dominate the buying, and no single recent sell may dwarf
//     the reserve.
//
// Exits are mechanical: partial take-profit, hard take-profit, trailing stop from the
// best mark since entry, stop-loss, stale/no-trade exit, and a maximum holding time.
// One entry per mint, a small cap on concurrent positions, and a global entry budget
// keep a bad hour from compounding. No randomness is used anywhere: the same event
// stream always produces the same orders.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  /** SOL lamports targeted per entry (the reserve cap may shrink it). */
  stakeLamports: number;
  /** Smallest acceptable buy; below this the round trip is not worth its fees. */
  minStakeLamports: number;
  maxConcurrent: number;
  maxEntries: number;
  minAgeSlots: number;
  maxAgeSlots: number;
  minReserveSol: number;
  maxReserveSol: number;
  minTrades: number;
  minBuyers: number;
  /** Recent-flow window length, in slots. */
  flowWindowSlots: number;
  minFlowTrades: number;
  /** Buy share of recent SOL flow, 0..1. */
  minBuyShare: number;
  /** Price vs first observed price must lie inside [min, max] (multiples). */
  minRunup: number;
  maxRunup: number;
  /** Price must not have risen more than this multiple over the short lookback. */
  maxShortSpike: number;
  shortLookbackSlots: number;
  /** Price must be at least this fraction of its peak (not in free fall). */
  minPeakFraction: number;
  /** Creator share of all buy SOL must stay below this. */
  maxCreatorShare: number;
  /** Largest single recent sell, as a fraction of real reserve. */
  maxSingleSellReserveFrac: number;
  /** Exit multiples measured on estimated sell proceeds / cost. */
  partialTp: number;
  partialFrac: number;
  hardTp: number;
  stopLoss: number;
  /** Trailing exit arms once the peak multiple reaches this, then exits on this give-back. */
  trailArm: number;
  trailGiveback: number;
  maxHoldSlots: number;
  staleSlots: number;
  /** After a losing exit, pause new entries for this many slots. */
  lossCooldownSlots: number;
  /** Stop opening after this many consecutive losing exits until a win resets it. */
  maxLossStreak: number;
  buySlippageBps: number;
  sellSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeLamports: 120_000_000, // 0.12 SOL target; the 1%-of-reserve cap usually binds first
  minStakeLamports: 15_000_000, // 0.015 SOL (above the 0.01 SOL round-trip bar)
  maxConcurrent: 5,
  maxEntries: 160,
  minAgeSlots: 45,
  maxAgeSlots: 2200,
  minReserveSol: 8,
  maxReserveSol: 60,
  minTrades: 4,
  minBuyers: 24,
  flowWindowSlots: 400,
  minFlowTrades: 5,
  minBuyShare: 0.65,
  minRunup: 1.0,
  maxRunup: 10,
  maxShortSpike: 1.4,
  shortLookbackSlots: 60,
  minPeakFraction: 0.92,
  maxCreatorShare: 0.8,
  maxSingleSellReserveFrac: 0.35,
  partialTp: 99, // disabled: the trailing exit does the profit-taking
  partialFrac: 0.5,
  hardTp: 99, // disabled for the same reason; winners are trailed, not capped
  stopLoss: 0.8,
  trailArm: 1.5,
  trailGiveback: 0.38,
  maxHoldSlots: 450,
  staleSlots: 900,
  lossCooldownSlots: 200,
  maxLossStreak: 4,
  buySlippageBps: 900,
  sellSlippageBps: 1500,
};

interface FlowPrint {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: string;
  createdSlot: number | null;
  creator: string | null;
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  trades: number;
  buyers: Set<string>;
  buySol: number;
  creatorBuySol: number;
  flow: FlowPrint[];
  priceHist: { slot: number; price: number }[];
  entered: boolean;
  // Position bookkeeping (filled from harness fills / account marks).
  entrySlot: number;
  peakMultiple: number;
  partialTaken: boolean;
  sellPendingUntil: number;
  buyPendingUntil: number;
  costSeen: number;
}

const SOL = 1e9;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n || vq <= 0n) return 0;
  // Scale to keep float precision on both sides.
  return Number(vq) / Number(vt);
}

/** Estimated SOL proceeds (lamports, float) for selling `tokens` into the curve. */
function sellProceeds(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens <= 0n || vq <= 0n || vt <= 0n) return 0;
  const gross = (Number(tokens) * Number(vq)) / (Number(vt) + Number(tokens));
  return gross * (1 - 0.0125); // protocol + creator fee allowance
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const p = params;
  const coins = new Map<string, Coin>();
  let entries = 0;
  let lossStreak = 0;
  let cooldownUntil = -1;
  // Realised result per closed mint, to drive the loss-streak brake.
  const closedPnl = new Map<string, number>();
  const spentByMint = new Map<string, number>();
  const receivedByMint = new Map<string, number>();

  function coin(mint: string): Coin {
    let c = coins.get(mint);
    if (!c) {
      c = {
        mint,
        createdSlot: null,
        creator: null,
        firstPrice: 0,
        peakPrice: 0,
        lastPrice: 0,
        lastTradeSlot: -1,
        trades: 0,
        buyers: new Set(),
        buySol: 0,
        creatorBuySol: 0,
        flow: [],
        priceHist: [],
        entered: false,
        entrySlot: -1,
        peakMultiple: 0,
        partialTaken: false,
        sellPendingUntil: -1,
        buyPendingUntil: -1,
        costSeen: 0,
      };
      coins.set(mint, c);
    }
    return c;
  }

  function observe(state: BotState, batch: Batch): Set<string> {
    const touched = new Set<string>();
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const quote = Number(BigInt(f.quote_lamports));
      if (f.side === 'buy') {
        spentByMint.set(f.mint, (spentByMint.get(f.mint) ?? 0) + quote);
        const c = coin(f.mint);
        if (c.entrySlot < 0) c.entrySlot = f.slot;
      } else {
        receivedByMint.set(f.mint, (receivedByMint.get(f.mint) ?? 0) + quote);
      }
    }
    // A mint whose position vanished after we sold is closed: score it for the brake.
    for (const [mint, spent] of spentByMint) {
      if (closedPnl.has(mint)) continue;
      if (state.positions.has(mint)) continue;
      const received = receivedByMint.get(mint) ?? 0;
      if (received <= 0) continue;
      const pnl = received - spent;
      closedPnl.set(mint, pnl);
      if (pnl > 0) {
        lossStreak = 0;
      } else {
        lossStreak += 1;
        // A long pause after a bad streak, then the brake resets: halting for good
        // would forfeit the minimum-activity guardrail on a long window.
        if (lossStreak >= p.maxLossStreak) {
          cooldownUntil = Math.max(cooldownUntil, batch.slot + p.lossCooldownSlots * 10);
          lossStreak = 0;
        } else {
          cooldownUntil = Math.max(cooldownUntil, batch.slot + p.lossCooldownSlots);
        }
      }
    }

    for (const e of batch.events) {
      const c = coin(e.mint);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        c.creator = e.creator;
        const px = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (px > 0) {
          c.firstPrice = px;
          c.peakPrice = px;
          c.lastPrice = px;
        }
      } else if (e.event === 'TradeEvent') {
        const px = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (px > 0) {
          if (c.firstPrice === 0) c.firstPrice = px;
          c.lastPrice = px;
          if (px > c.peakPrice) c.peakPrice = px;
          const hist = c.priceHist;
          if (hist.length === 0 || hist[hist.length - 1].slot < e.slot) {
            hist.push({ slot: e.slot, price: px });
            if (hist.length > 240) hist.splice(0, hist.length - 240);
          } else {
            hist[hist.length - 1].price = px;
          }
        }
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        if (e.is_buy) {
          c.buyers.add(e.user);
          c.buySol += sol;
          if (c.creator !== null && e.user === c.creator) c.creatorBuySol += sol;
        }
        c.flow.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
        if (c.flow.length > 400) c.flow.splice(0, c.flow.length - 400);
      }
    }
    return touched;
  }

  function priceAgo(c: Coin, slot: number): number {
    let best = 0;
    for (const h of c.priceHist) {
      if (h.slot <= slot) best = h.price;
      else break;
    }
    return best;
  }

  /** Returns a quality score > 0 when the coin passes every entry filter, else -1. */
  function entryScore(state: BotState, c: Coin, slot: number): number {
    if (c.entered || c.createdSlot === null) return -1;
    const age = slot - c.createdSlot;
    if (age < p.minAgeSlots || age > p.maxAgeSlots) return -1;
    const curve = state.curves.get(c.mint);
    if (!curve || curve.complete) return -1;
    const reserveSol = Number(curve.real_quote_reserves) / SOL;
    if (reserveSol < p.minReserveSol || reserveSol > p.maxReserveSol) return -1;
    if (c.trades < p.minTrades || c.buyers.size < p.minBuyers) return -1;
    if (c.firstPrice <= 0 || c.lastPrice <= 0) return -1;
    const runup = c.lastPrice / c.firstPrice;
    if (runup < p.minRunup || runup > p.maxRunup) return -1;
    if (c.peakPrice > 0 && c.lastPrice < c.peakPrice * p.minPeakFraction) return -1;
    const ago = priceAgo(c, slot - p.shortLookbackSlots);
    if (ago > 0 && c.lastPrice / ago > p.maxShortSpike) return -1;
    if (c.buySol > 0 && c.creatorBuySol / c.buySol > p.maxCreatorShare) return -1;

    let flowTrades = 0;
    let flowBuy = 0;
    let flowSell = 0;
    let biggestSell = 0;
    const flowBuyers = new Set<string>();
    for (const f of c.flow) {
      if (f.slot < slot - p.flowWindowSlots) continue;
      flowTrades += 1;
      if (f.buy) {
        flowBuy += f.sol;
        flowBuyers.add(f.user);
      } else {
        flowSell += f.sol;
        if (f.sol > biggestSell) biggestSell = f.sol;
      }
    }
    if (flowTrades < p.minFlowTrades) return -1;
    const flowTotal = flowBuy + flowSell;
    if (flowTotal <= 0) return -1;
    const buyShare = flowBuy / flowTotal;
    if (buyShare < p.minBuyShare) return -1;
    if (biggestSell > reserveSol * p.maxSingleSellReserveFrac) return -1;
    if (flowBuyers.size < 4) return -1;

    // Deterministic quality score: breadth and flow dominate, runup is a mild tilt.
    const breadth = Math.min(c.buyers.size, 60) / 60;
    const depth = Math.min(reserveSol, 40) / 40;
    const momentum = Math.min(Math.log(runup), 1.2) / 1.2;
    return 3 * buyShare + 2 * breadth + 1.5 * depth + momentum + Math.min(flowBuyers.size, 25) / 25;
  }

  return {
    onBatch(state, batch) {
      const slot = batch.slot;
      const touched = observe(state, batch);
      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;

      // ---- exits first: freeing a slot matters more than opening a new one ----
      for (const [mint, holding] of state.positions) {
        if (orders.length >= maxOrders) break;
        const c = coin(mint);
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (slot < c.sellPendingUntil) continue;
        const cost = Number(holding.cost_lamports);
        if (cost <= 0) continue;
        const proceeds = sellProceeds(holding.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const multiple = proceeds / cost;
        if (multiple > c.peakMultiple) c.peakMultiple = multiple;
        const heldFor = c.entrySlot >= 0 ? slot - c.entrySlot : 0;
        const stale = c.lastTradeSlot >= 0 && slot - c.lastTradeSlot > p.staleSlots;

        let sellFrac = 0;
        if (multiple >= p.hardTp) sellFrac = 1;
        else if (c.peakMultiple >= p.trailArm && multiple <= c.peakMultiple * (1 - p.trailGiveback)) sellFrac = 1;
        else if (multiple <= p.stopLoss && heldFor >= 6) sellFrac = 1;
        else if (!c.partialTaken && multiple >= p.partialTp) sellFrac = p.partialFrac;
        else if (stale) sellFrac = 1;
        else if (heldFor > p.maxHoldSlots) sellFrac = 1;
        else if (heldFor > p.maxHoldSlots / 2 && multiple < 1.05) sellFrac = 1;

        if (sellFrac > 0) {
          let tokens =
            sellFrac >= 1 ? holding.token_amount : (holding.token_amount * BigInt(Math.round(sellFrac * 1000))) / 1000n;
          // A sell whose gross proceeds exceed the real SOL reserve is rejected
          // outright; cap the size to what the reserve can actually pay.
          const vq = curve.virtual_quote_reserves;
          const vt = curve.virtual_token_reserves;
          const payable = (curve.real_quote_reserves * 92n) / 100n;
          if (vq > payable && payable > 0n) {
            const maxTokens = (payable * vt) / (vq - payable);
            if (tokens > maxTokens) tokens = maxTokens;
          }
          if (tokens > 0n) {
            orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: p.sellSlippageBps });
            c.sellPendingUntil = slot + 12;
            if (sellFrac < 1) c.partialTaken = true;
          }
        }
      }

      // ---- entries ----
      const committed = state.committedPositionCount();
      const slotsFree = Math.min(p.maxConcurrent, state.hello.caps.max_open_positions) - committed;
      if (
        slotsFree > 0 &&
        entries < p.maxEntries &&
        slot >= cooldownUntil &&
        lossStreak < p.maxLossStreak &&
        orders.length < maxOrders
      ) {
        const candidates: { c: Coin; score: number }[] = [];
        for (const mint of touched) {
          if (state.positions.has(mint)) continue;
          const c = coins.get(mint);
          if (!c || slot < c.buyPendingUntil) continue;
          const score = entryScore(state, c, slot);
          if (score > 0) candidates.push({ c, score });
        }
        candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));

        let free = state.freeCashLamports();
        const tx = state.txFeeLamports();
        let opened = 0;
        for (const { c } of candidates) {
          if (opened >= slotsFree || orders.length >= maxOrders) break;
          const cap = state.maxBuyLamports(c.mint);
          const wanted = BigInt(p.stakeLamports);
          const amount = cap < wanted ? (cap * 95n) / 100n : wanted;
          if (amount < BigInt(p.minStakeLamports)) continue;
          if (free < amount + tx) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
          c.entered = true;
          c.buyPendingUntil = slot + 30;
          c.entrySlot = slot;
          entries += 1;
          opened += 1;
          free -= amount + tx;
        }
      }

      // Prune long-dead, never-entered coins so memory stays flat on long windows.
      if (coins.size > 4000) {
        for (const [mint, c] of coins) {
          if (!c.entered && !state.positions.has(mint) && slot - c.lastTradeSlot > 6000) coins.delete(mint);
          if (coins.size <= 3000) break;
        }
      }
      return orders;
    },
  };
}
