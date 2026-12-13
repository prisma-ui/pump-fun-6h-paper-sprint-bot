// Pump.fun 6h Paper Sprint — selective momentum with right-tail discipline.
//
// The arithmetic that shapes everything here: protocol + creator fees run
// about 1.25% a side, so a round trip costs roughly 2.5% before slippage,
// and the order cap (1% of a coin's real SOL reserve per reply) means a
// meaningful stake only exists once a coin already holds several SOL of
// real reserve. An offline study of this exact setup showed indiscriminate
// strategies bleed out on fees: most Pump.fun coins go to zero, so activity
// is a cost, not a virtue. Places go by net PnL and a paid place requires
// finishing above holding cash — but this is a PnL-ranked contest, so a
// bot built only to not lose cannot win it either: tiny tickets cannot
// reach the top places even when one catches a runner. The sizing below
// is therefore convex by design — meaningful stakes, winners allowed to
// run — while the entry filters and hard stop keep the bleed disciplined.
//
// Strategy, in one paragraph: watch every new curve, but only buy when the
// tape already proves demand — strong net buy pressure over a recent window
// from many distinct buyers (not one wallet wash-trading itself), a real
// reserve big enough that the 1% cap allows a stake worth the fees, and a
// price that has risen enough to confirm momentum but not so vertically
// that the entry is chasing the top of a candle. Stake is capped per coin,
// positions are capped well under the 10 SOL bankroll, and most cash stays
// unspent if nothing qualifies. Exits protect the right tail instead of
// scalping it: take half off into strength, let the rest ride a trailing
// stop, cut losers hard at a fixed stop, and time-stop anything stale —
// a coin that has not moved in ~15 minutes is dead money paying rent.
//
// One guardrail shapes the pacing: the run must touch at least 20 distinct
// mints. Over a 6-hour window that is roughly one qualifying coin every 18
// minutes, so the entry filters relax gradually if the bot falls behind
// that pace, rather than panic-buying junk at the end.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type OrderInput,
  type TradeEventRecord,
} from "./vendor/makefun-bot.ts";

// ---- sizing ---------------------------------------------------------------
// Dev-window grading of the first version (0.20 SOL stakes, loose filters)
// lost 3.76 SOL over 202 coins: momentum entries after a confirmed rise are
// mostly buying other people's exits. The tiny-ticket correction (0.03 SOL
// stakes, 0.15 SOL deployed) graded at only -0.060 SOL over 27 coins —
// disciplined, but too small to matter in a PnL-ranked contest: even a
// 5x runner on a 0.03 SOL ticket adds ~0.12 SOL, nowhere near a top place.
// So sizing moves back up for convexity while keeping the strict filters
// that did the real work: 0.10 SOL max stake, 0.50 SOL max deployed (5% of
// the 10 SOL bankroll), mints still capped near the guardrail. A runner
// can now actually move the ranking; the -30% hard stop bounds each loss.
const MAX_STAKE_LAMPORTS = LAMPORTS_PER_SOL / 10n; // 0.10 SOL per coin
const MIN_STAKE_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL floor
const MAX_DEPLOYED_LAMPORTS = LAMPORTS_PER_SOL / 2n; // 0.50 SOL at risk
const MAX_MINTS = 30; // guardrail is 20; a little headroom, no churn

// ---- entry filters ----------------------------------------------------------
const WINDOW_SLOTS = 150; // ~60s of tape for buy-pressure measurement
const MIN_AGE_SLOTS = 25; // let the first snipers reveal themselves
const MAX_AGE_SLOTS = 4_500; // ~30 min: older than this, momentum is stale
// Pump.fun reversals are violent, but a trail that is too tight scalps the
// right tail this sizing exists to catch, hence the wider 25% trail below.
const MIN_BUY_SOL_WINDOW = 2.0; // net demand must be real money
const MIN_BUY_SELL_RATIO = 3;
const MIN_DISTINCT_BUYERS = 8;
const MAX_SINGLE_BUYER_SHARE = 0.35; // one wallet is not a crowd
const MIN_RISE = 0.2; // momentum confirmed...
const MAX_RISE = 0.8; // ...but never chase a vertical candle

// ---- exits ------------------------------------------------------------------
// Let winners run: with convex sizing the right tail is the whole point,
// so half comes off only at +80% and the trail arms at +50% with room to
// breathe (25% drawdown). The -30% hard stop is unchanged — convexity on
// the upside, discipline on the downside. Positions in profit get double
// the time stop before being called stale.
const TAKE_PROFIT_RATIO = 1.8; // sell half at +80%
const TRAIL_ARM_RATIO = 1.5; // trailing stop arms once up 50%
const TRAIL_DRAWDOWN = 0.25; // exit if price falls 25% from the peak
const STOP_LOSS_RATIO = 0.7; // hard cut at -30%
const TIME_STOP_SLOTS = 1_500; // ~10 min stale => leave (20 min if in profit)
const TIME_STOP_MIN_RATIO = 1.1;

// ---- slippage (bps): entries can afford to miss, exits cannot --------------
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1_200;
const STOP_SLIPPAGE_BPS = 2_500;

// ---- pacing for the 20-distinct-mints guardrail -----------------------------
const RUN_SLOTS = 54_000; // 6h at ~0.4s/slot
const TARGET_MINTS = 24; // a little headroom over the 20 minimum

interface Tape {
  createdSlot: number;
  trades: { slot: number; buy: boolean; sol: number; user: string }[];
  pricePoints: { slot: number; price: number }[];
  bought: boolean;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  tookProfit: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
let firstSlot: number | null = null;
let mintsTraded = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function recordTrade(e: TradeEventRecord): void {
  let tape = tapes.get(e.mint);
  if (tape === undefined) {
    tape = { createdSlot: e.slot, trades: [], pricePoints: [], bought: false };
    tapes.set(e.mint, tape);
  }
  tape.trades.push({
    slot: e.slot,
    buy: e.is_buy,
    sol: Number(BigInt(e.quote_amount)) / 1e9,
    user: e.user,
  });
  const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
  if (price > 0) tape.pricePoints.push({ slot: e.slot, price });
  // Keep memory bounded on a 6h firehose: only the recent tape matters.
  const cutoff = e.slot - WINDOW_SLOTS * 4;
  while (tape.trades.length > 0 && tape.trades[0]!.slot < cutoff) tape.trades.shift();
  while (tape.pricePoints.length > 2 && tape.pricePoints[0]!.slot < cutoff) {
    tape.pricePoints.shift();
  }
}

/** 1 = strict filters; grows toward ~2.2 as the mint-pace deficit grows. */
function relaxation(slot: number): number {
  if (firstSlot === null) return 1;
  const elapsed = Math.max(0, slot - firstSlot);
  const expected = (TARGET_MINTS * elapsed) / RUN_SLOTS;
  const deficit = expected - mintsTraded;
  if (deficit <= 0) return 1;
  return Math.min(2.2, 1 + deficit * 0.35);
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = batch.slot;
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];
    const relax = relaxation(batch.slot);

    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        if (!tapes.has(e.mint)) {
          tapes.set(e.mint, {
            createdSlot: e.slot,
            trades: [],
            pricePoints: [],
            bought: false,
          });
        }
      } else if (e.event === "TradeEvent") {
        recordTrade(e);
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // ---- exits first: protecting capital outranks finding entries --------
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
      let meta = held.get(mint);
      if (meta === undefined) {
        meta = { entrySlot: batch.slot, peakRatio: 1, tookProfit: false };
        held.set(mint, meta);
      }
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || holding.cost_lamports === 0n) continue;
      // Mark value net of an estimated sell fee, against cost incl. buy fee.
      const value = Number(holding.token_amount) * price * 0.9875;
      const ratio = value / Number(holding.cost_lamports);
      if (ratio > meta.peakRatio) meta.peakRatio = ratio;

      const sell = (fraction: number, slippage: number): void => {
        if (orders.length >= caps.max_orders_per_batch) return;
        const amount =
          fraction >= 1
            ? holding.token_amount
            : (holding.token_amount * BigInt(Math.round(fraction * 100))) / 100n;
        if (amount <= 0n) return;
        orders.push({
          side: "sell",
          mint,
          token_amount: amount,
          max_slippage_bps: slippage,
        });
        pendingMints.add(mint);
      };

      if (ratio <= STOP_LOSS_RATIO) {
        sell(1, STOP_SLIPPAGE_BPS); // hard cut, no debate
      } else if (meta.peakRatio >= TRAIL_ARM_RATIO && ratio <= meta.peakRatio * (1 - TRAIL_DRAWDOWN)) {
        sell(1, SELL_SLIPPAGE_BPS); // right tail banked by the trail
      } else if (!meta.tookProfit && ratio >= TAKE_PROFIT_RATIO) {
        meta.tookProfit = true;
        sell(0.5, SELL_SLIPPAGE_BPS); // half off, rest rides the trail
      } else if (
        // Stale positions leave after ~10 min; one in profit (but not yet
        // at the trail) earns double that before being called dead money.
        batch.slot - meta.entrySlot >=
          (ratio >= 1 ? TIME_STOP_SLOTS * 2 : TIME_STOP_SLOTS) &&
        ratio < TIME_STOP_MIN_RATIO
      ) {
        sell(1, SELL_SLIPPAGE_BPS); // stale: free the slot and the cash
      }
    }

    // ---- entries ------------------------------------------------------------
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    let deployed = 0n;
    for (const h of state.positions.values()) deployed += h.cost_lamports;
    for (const p of state.pending.values()) {
      if (p.order.side === "buy") deployed += BigInt(p.order.quote_lamports);
    }

    if (slotsFree > 0 && deployed < MAX_DEPLOYED_LAMPORTS && mintsTraded < MAX_MINTS) {
      // Best candidates first: strongest net buy pressure in the window.
      const candidates: { mint: string; score: number }[] = [];
      for (const [mint, tape] of tapes) {
        if (tape.bought || pendingMints.has(mint) || state.positions.has(mint)) continue;
        const age = batch.slot - tape.createdSlot;
        if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (state.maxBuyLamports(mint) < MIN_STAKE_LAMPORTS) continue;

        const since = batch.slot - WINDOW_SLOTS;
        let buySol = 0;
        let sellSol = 0;
        const buyers = new Map<string, number>();
        for (const t of tape.trades) {
          if (t.slot < since) continue;
          if (t.buy) {
            buySol += t.sol;
            buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
          } else {
            sellSol += t.sol;
          }
        }
        if (buySol < MIN_BUY_SOL_WINDOW / relax) continue;
        if (buySol < (MIN_BUY_SELL_RATIO / relax) * Math.max(sellSol, 0.05)) continue;
        if (buyers.size < Math.max(3, Math.round(MIN_DISTINCT_BUYERS / relax))) continue;
        let biggest = 0;
        for (const v of buyers.values()) if (v > biggest) biggest = v;
        if (buySol > 0 && biggest / buySol > MAX_SINGLE_BUYER_SHARE * relax) continue;

        const points = tape.pricePoints;
        if (points.length < 2) continue;
        const now = points[points.length - 1]!.price;
        let then = points[0]!.price;
        for (const p of points) {
          if (p.slot <= since) then = p.price;
          else break;
        }
        if (then <= 0) continue;
        const rise = now / then - 1;
        if (rise < MIN_RISE / relax || rise > MAX_RISE * relax) continue;

        candidates.push({ mint, score: buySol - sellSol });
      }
      candidates.sort((a, b) => b.score - a.score);

      for (const c of candidates) {
        if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
        if (deployed >= MAX_DEPLOYED_LAMPORTS) break;
        const cap = state.maxBuyLamports(c.mint);
        let amount = cap < MAX_STAKE_LAMPORTS ? cap : MAX_STAKE_LAMPORTS;
        const room = MAX_DEPLOYED_LAMPORTS - deployed;
        if (amount > room) amount = room;
        if (amount < MIN_STAKE_LAMPORTS) continue;
        if (free < amount + tx) continue;
        orders.push({
          side: "buy",
          mint: c.mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        const tape = tapes.get(c.mint);
        if (tape !== undefined) tape.bought = true;
        held.set(c.mint, { entrySlot: batch.slot, peakRatio: 1, tookProfit: false });
        mintsTraded += 1;
        free -= amount + tx;
        deployed += amount;
        slotsFree -= 1;
      }
    }

    // Prune dead tapes so a 6h run stays lean.
    if (batch.seq % 500 === 0) {
      for (const [mint, tape] of tapes) {
        if (batch.slot - tape.createdSlot > MAX_AGE_SLOTS && !state.positions.has(mint)) {
          tapes.delete(mint);
        }
      }
    }

    return orders;
  },
});
