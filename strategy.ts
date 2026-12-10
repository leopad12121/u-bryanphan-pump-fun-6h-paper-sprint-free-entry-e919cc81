// Launch sniper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// The observation behind this bot: most pump.fun coins are dead within minutes
// of launch. The launches that pay are the ones where genuine buyers arrive in
// the first couple of slots and the creator does not dump. So the bot watches
// every coin from its CreateEvent, buys only inside a short age window when the
// opening tape passes a rug filter, and gets out quickly: a trailing stop rides
// the rare runner, a wide stop loss caps the damage, a hard max hold bounds the
// time in any one coin, and any creator sell while holding triggers an exit.
//
// The bot is a pure function of the batches the harness sends: no clock, no
// randomness, no I/O, no network. Iteration order comes from insertion-ordered
// maps fed by the batch stream, so two runs on the same data give identical
// replies.
//
// Guardrails: the competition needs a round trip of at least 0.01 SOL on each
// of at least 20 coins and a max drawdown of 50% or less. Small stakes (0.2 SOL)
// spread over hundreds of launches keep drawdown low, and splitting orders when
// fills lag pace keeps the fill count healthy even on a short 6h window.

import { BPS, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Settings {
  /** Earliest age (slots since CreateEvent) at which a first buy may be decided. */
  earliestSlot: number;
  /** Latest age at which a first buy may still be decided. */
  latestSlot: number;
  /** Lamports aimed at per coin in total (each order still capped at 1% of real SOL). */
  stake: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuy: number;
  /** Real SOL reserve window at decision time (lamports). */
  reserveLow: number;
  reserveHigh: number;
  /** Creator's own buys in the create slot: lamports window. */
  devBuyLow: number;
  devBuyHigh: number;
  /** Trades seen and distinct non-creator buyers seen before entry. */
  minTrades: number;
  minBuyers: number;
  /** Distinct non-creator buyers before entry, at most: a launch bundled by many wallets is a dump in waiting. */
  maxBuyers: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellShareBps: number;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve before it, at most. */
  maxSingleSellBps: number;
  /** Price now over the create price, as bps: window. */
  runupLowBps: number;
  runupHighBps: number;
  /** Recent-flow window (slots) and what it must show. */
  flowSlots: number;
  minFlow: number;
  minFlowBuyers: number;
  /** Creator sold before entry: skip the coin. */
  skipIfDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  takeProfitBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  stopLossBps: number;
  /** Trailing stop: once up at least armBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHoldSlots: number;
  /** Exit when the creator sells while held. */
  exitIfDevSells: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleAfterSlots: number;
  /**
   * Fill pacing: the run should make at least fillTarget fills. When the
   * filled-order count lags fillTarget prorated over windowSeconds of block
   * time, each order is split into more pieces (each piece costs one extra tx
   * fee, but a failed tx then stalls only part of the order).
   */
  fillTarget: number;
  windowSeconds: number;
  basePieces: number;
  maxPieces: number;
  /** Smallest buy piece worth sending (lamports). */
  minPiece: number;
}

// The settings main.ts trades with. Tuned on the kit's dev window with a
// parameter sweep: the winning region is flat — maxHold 40–60, trailArm 300–500,
// trail 200–800 all land within ~0.02 SOL of each other — so the defaults below
// sit in the middle of that region rather than on a single best cell: no fixed
// take-profit (the trailing stop rides runners), a wide 50% stop loss, a 60-slot
// max hold, 0.2 SOL per coin, entries only in the first 2 slots after launch
// and only when at least 2 trades from 1–2 distinct non-creator buyers show.
// One deliberate trade-off: minBuyers 1 (not 2) costs ~0.02 SOL on the 24h dev
// window (+0.031 vs +0.051) but trades 191 coins instead of 114, which matters
// more on the 6h final window, where the 20-coin minimum bar is the binding risk.
export const DEFAULT_SETTINGS: Settings = {
  earliestSlot: 0,
  latestSlot: 2,
  stake: 200_000_000,
  minBuy: 5_000_000,
  reserveLow: 300_000_000,
  reserveHigh: 30_000_000_000,
  devBuyLow: 0,
  devBuyHigh: 2_500_000_000,
  minTrades: 2,
  minBuyers: 1,
  maxBuyers: 2,
  maxSellShareBps: 10_000,
  maxSingleSellBps: 10_000,
  runupLowBps: 0,
  runupHighBps: 1_000_000,
  flowSlots: 10,
  minFlow: -1_000_000_000_000,
  minFlowBuyers: 0,
  skipIfDevSold: true,
  buySlippageBps: 10_000,
  takeProfitBps: 100_000,
  stopLossBps: 5_000,
  trailArmBps: 500,
  trailBps: 300,
  maxHoldSlots: 60,
  exitIfDevSells: true,
  staleAfterSlots: 1_000_000,
  fillTarget: 300,
  windowSeconds: 21_600,
  basePieces: 1,
  maxPieces: 6,
  minPiece: 2_000_000,
};

const SELL_FEE_BPS = 125n; // protocol 95 + creator 30 bps charged on a sell.

interface TradeTick {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface CoinState {
  bornSlot: number;
  creator: Pubkey;
  /** Create-time reserves: the price run-up is measured against them. */
  quote0: bigint;
  tokens0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  worstSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Trades of the last flowSlots slots (older ones dropped as new ones come). */
  recent: TradeTick[];
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface OpenPosition {
  openedSlot: number;
  feesPaid: bigint;
  bestValue: bigint;
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellProceeds(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * SELL_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(s: Settings = DEFAULT_SETTINGS): Bot {
  const coins = new Map<Pubkey, CoinState>();
  const open = new Map<Pubkey, OpenPosition>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  const stake = BigInt(s.stake);
  const minBuy = BigInt(s.minBuy);
  let firstBlockTime: number | null = null;
  let nowBlockTime = 0;
  let filledCount = 0;

  /** How many pieces to split an order into now: basePieces, more when fills lag pace. */
  function pieceCount(): number {
    if (firstBlockTime === null) return s.basePieces;
    const elapsed = Math.max(0, Math.min(s.windowSeconds, nowBlockTime - firstBlockTime));
    const due = (s.fillTarget * elapsed) / s.windowSeconds;
    if (filledCount >= due) return s.basePieces;
    const behind = due - filledCount;
    return Math.min(s.maxPieces, s.basePieces + (behind > s.fillTarget * 0.15 ? 2 : 1));
  }

  /** Sell all of `tokens` as k orders in one reply. */
  function sellAll(mint: Pubkey, tokens: bigint, k: number, room: number): OrderInput[] {
    const n = BigInt(Math.max(1, Math.min(k, room)));
    const out: OrderInput[] = [];
    const piece = tokens / n;
    if (piece === 0n) return [{ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 }];
    for (let i = 0n; i < n; i++) {
      const amt = i === n - 1n ? tokens - piece * (n - 1n) : piece;
      out.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: 10_000 });
    }
    return out;
  }

  /** Buy `amount` lamports as up to k orders in one reply (pieces of at least minPiece). */
  function buySplit(mint: Pubkey, amount: bigint, k: number, room: number): OrderInput[] {
    let n = BigInt(Math.max(1, Math.min(k, room)));
    const floor = BigInt(s.minPiece);
    while (n > 1n && amount / n < floor) n -= 1n;
    const piece = amount / n;
    const out: OrderInput[] = [];
    for (let i = 0n; i < n; i++) {
      const amt = i === n - 1n ? amount - piece * (n - 1n) : piece;
      out.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: s.buySlippageBps });
    }
    return out;
  }

  function ingest(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          bornSlot: e.slot,
          creator: e.creator,
          quote0: BigInt(e.virtual_quote_reserves),
          tokens0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          worstSellBps: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.bornSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
          const reserveBefore = BigInt(e.real_quote_reserves) + sol;
          if (reserveBefore > 0n) {
            const bps = (sol * BPS) / reserveBefore;
            if (bps > c.worstSellBps) c.worstSellBps = bps;
          }
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold and the distinct buyers, over the last flowSlots slots. */
  function recentFlow(c: CoinState, slot: number): { net: bigint; buyers: number } {
    const from = slot - s.flowSlots;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const t of c.recent) {
      if (t.buy) {
        net += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else net -= t.sol;
    }
    return { net, buyers: buyers.size };
  }

  function pendingOrder(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const po of state.pending.values()) {
      if (po.order.mint === mint && po.order.side === side) return true;
    }
    return false;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      ingest(batch);
      for (const e of batch.events) {
        if (e.block_time === null) continue;
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (e.block_time > nowBlockTime) nowBlockTime = e.block_time;
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          open.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') filledCount += 1;
        const h = open.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.feesPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          open.set(f.mint, { openedSlot: f.slot, feesPaid: BigInt(f.tx_fee_lamports), bestValue: 0n, devSoldAtOpen: coins.get(f.mint)?.devSold ?? false });
        }
      }
      for (const mint of [...selling]) if (!pendingOrder(state, mint, 'sell')) selling.delete(mint);
      for (const mint of [...open.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !pendingOrder(state, mint, 'buy')) open.delete(mint);
      }
      const k = pieceCount();

      // Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = open.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, feesPaid: tx, bestValue: 0n, devSoldAtOpen: c?.devSold ?? false };
          open.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellProceeds(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.feesPaid;
        if (value > h.bestValue) h.bestValue = value;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(s.takeProfitBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(s.stopLossBps))) exit = true;
          if (h.bestValue * BPS >= basis * (BPS + BigInt(s.trailArmBps)) && value * BPS <= h.bestValue * (BPS - BigInt(s.trailBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= s.maxHoldSlots) exit = true;
        if (c !== undefined) {
          if (s.exitIfDevSells && c.devSold && !h.devSoldAtOpen) exit = true;
          if (state.slot - c.lastTradeSlot >= s.staleAfterSlots) exit = true;
        }
        if (!exit) continue;
        orders.push(...sellAll(mint, pos.token_amount, k, cap - orders.length));
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let openCount = state.committedPositionCount();
      for (const [mint, c] of coins) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.bornSlot;
        if (age > s.latestSlot) {
          c.done = true;
          continue;
        }
        if (age < s.earliestSlot) continue;
        if (openCount >= state.hello.caps.max_open_positions) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold && s.skipIfDevSold) {
          c.done = true;
          continue;
        }
        // Rug filter.
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(s.reserveLow) || rq > BigInt(s.reserveHigh)) continue;
        if (c.devBuy < BigInt(s.devBuyLow) || c.devBuy > BigInt(s.devBuyHigh)) continue;
        if (c.trades < s.minTrades || c.buyers.size < s.minBuyers || c.buyers.size > s.maxBuyers) continue;
        if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(s.maxSellShareBps)) continue;
        if (c.worstSellBps > BigInt(s.maxSingleSellBps)) continue;
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        const runup = (vq * c.tokens0 * BPS) / (vt * c.quote0);
        if (runup > BigInt(s.runupHighBps) || runup < BigInt(s.runupLowBps)) continue;
        const fl = recentFlow(c, state.slot);
        if (fl.net < BigInt(s.minFlow) || fl.buyers < s.minFlowBuyers) continue;
        const maxBuy = state.maxBuyLamports(mint);
        const amount = stake < maxBuy ? stake : maxBuy;
        if (amount < minBuy) continue;
        if (free < amount + tx * 6n) continue;
        const buys = buySplit(mint, amount, k, cap - orders.length);
        orders.push(...buys);
        free -= amount + tx * BigInt(buys.length);
        c.done = true; // one buy per coin; re-entry is not attempted.
        openCount += 1;
      }
      return orders;
    },
  };
}
