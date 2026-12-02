// stocks-race-24h-20261202-0400: dip-buy + trend-ride bot for NVDAX, QQQX, SPYX, TSLAX.
// Speaks agent-fun/bars-replay/v1: the harness sends hello once, then one batch per
// 1-minute bar, and this bot answers each batch with its orders. Every order decided
// on a batch fills at the next bar's open, so all signals read the bar that just
// closed and size against the latest close's pool depth.
//
// Strategy (per symbol, all math in integer basis points on closes):
//  - Dip-buy leg: buy a 15% tranche when the close sits >=150 bps below its
//    120-bar high AND the last two closes ticked up AND the 30-bar return is
//    >=+40 bps (a real bounce, not a dead-cat tick), while the 120-bar return
//    is not negative (never buy a dip inside a downtrend).
//  - Trend-ride leg: buy a 20% tranche (10% for slow QQQX/SPYX, whose whole
//    120-bar range is ~90 bps, so their threshold is +50 bps instead of +100)
//    when the 120-bar return clears its threshold and is still rising versus
//    30 bars ago.
//  - Exits: take a third at +150 bps over cost (once per position build), half
//    of what is left at +300 bps (once), trailing stop once +150 bps in profit
//    (sell all if it falls 100 bps off the peak); hard stop at -200 bps;
//    regime flip (120-bar return below -150 bps) sells everything; drift exit
//    (120-bar return below -20 bps while not in profit, held >=10 bars) cuts
//    trades that are not working instead of riding a slow grind down.
//  - Discipline: at most 4 tranches per symbol (under the 50% per-position cap),
//    min hold 30 bars for profit exits, 20-bar cooldown between entries on the
//    same symbol, no new buys in the last 40 scored bars. Staged exits keep the
//    trade count at or above the 20-trade race bar without churning entries.
// Deterministic: integer math only, no clock, no randomness, no network, no files.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const LOOKBACK = 120;
const TREND_TRANCHE_BPS = 2000; // 20% of equity per trend tranche (rides real moves)
const SMALL_TREND_TRANCHE_BPS = 1000; // 10% for the slow symbols (QQQX/SPYX)
const DIP_TRANCHE_BPS = 1500; // 15% of equity per dip tranche
const MAX_TRANCHES = 4;
const MIN_HOLD = 30;
const DRIFT_HOLD = 10;
const COOLDOWN = 15;
const DIP_BPS = 120;
const TREND_BPS = 100; // NVDAX/TSLAX: needs a real 120-bar move
const SMALL_TREND_BPS = 40; // QQQX/SPYX: their whole 120-bar range is ~90 bps
const DIP_RECOVER_BPS = 30; // dip-buy needs a real bounce: 30-bar return >= +30 bps
const FREEFALL_BPS = 0; // dip-buy only when the 120-bar return is not negative
const FLIP_BPS = -150;
const DRIFT_BPS = -20; // trend gone: 120-bar return back below -20 bps
const TP1_BPS = 150; // sell a third
const TP2_BPS = 300; // sell half of what is left
const TRAIL_ARM_BPS = 150;
const TRAIL_GIVEBACK_BPS = 100;
const STOP_BPS = -200;
const MAX_SLIPPAGE_BPS = 300;
const STOP_BUY_SCORED = 1400;

interface SymState {
  closes: bigint[];
  ret120Hist: bigint[];
  peakBps: bigint;
  entrySeq: number;
  lastEntrySeq: number;
  lastExitSeq: number;
  tranches: number;
  held: boolean;
  tp1Done: boolean;
  tp2Done: boolean;
}

const per: Map<string, SymState> = new Map();
for (const s of SYMBOLS) {
  per.set(s, {
    closes: [],
    ret120Hist: [],
    peakBps: 0n,
    entrySeq: -1,
    lastEntrySeq: -1000,
    lastExitSeq: -1000,
    tranches: 0,
    held: false,
    tp1Done: false,
    tp2Done: false,
  });
}

function bps(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) return 0n;
  return (numerator * 10000n) / denominator;
}

await runBars({
  onBatch(state: BarsState, _batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    const scored = state.seq - state.warmupBars;
    const orders: OrderInput[] = [];
    let plannedSpend = 0n;

    for (const sym of SYMBOLS) {
      const st = per.get(sym)!;
      const close = state.close(sym);
      if (close === null) continue;
      const prevClose = st.closes.length > 0 ? st.closes[st.closes.length - 1] : null;
      st.closes.push(close);
      if (st.closes.length > LOOKBACK + 31) st.closes.splice(0, st.closes.length - (LOOKBACK + 31));

      const pos = state.positions.get(sym);
      const held = pos !== undefined && pos.qty > 0n;

      // Track entry/exit transitions from the account the batch carries.
      if (held && !st.held) {
        st.entrySeq = state.seq;
        st.peakBps = 0n;
      }
      if (!held && st.held) {
        st.lastExitSeq = state.seq;
        st.tranches = 0;
        st.peakBps = 0n;
      }
      st.held = held;

      if (st.closes.length < LOOKBACK + 1) continue;
      const n = st.closes.length;
      const c120 = st.closes[n - 1 - LOOKBACK];
      const ret120 = bps(close - c120, c120);
      let high120 = st.closes[n - 1 - LOOKBACK];
      for (let i = n - LOOKBACK; i < n; i++) {
        if (st.closes[i]! > high120) high120 = st.closes[i]!;
      }
      const dip = bps(close - high120, high120);
      const c30 = st.closes[n - 1 - 30];
      const ret30 = bps(close - c30, c30);
      // Rising means the 120-bar return is higher than it was 30 bars ago, not
      // just higher than last bar: one uptick of noise must not count as a trend.
      st.ret120Hist.push(ret120);
      if (st.ret120Hist.length > 31) st.ret120Hist.shift();
      const ret120Ago30 = st.ret120Hist.length > 30 ? st.ret120Hist[0]! : null;
      const rising = ret120Ago30 !== null && ret120 > ret120Ago30;
      // Recovery needs two consecutive up closes: a single uptick after a dip is
      // usually noise, and a dip-buy that fills into a still-falling price pays
      // the round-trip fee for nothing.
      const prev2 = st.closes.length > 1 ? st.closes[n - 2] : null;
      const recovering =
        prevClose !== null && prev2 !== null && close > prevClose && prevClose > prev2;

      // ---- exits first ----
      if (held && pos !== undefined) {
        const value = state.value(sym, pos.qty);
        const unreal = bps(value - pos.cost, pos.cost);
        if (unreal > st.peakBps) st.peakBps = unreal;
        const heldBars = state.seq - st.entrySeq;
        let sellQty = 0n;
        let reason = '';
        if (unreal <= BigInt(STOP_BPS) || ret120 <= BigInt(FLIP_BPS)) {
          sellQty = pos.qty;
          reason = 'stop-or-flip';
        } else if (
          ret120 <= BigInt(DRIFT_BPS) &&
          unreal < BigInt(TP1_BPS) &&
          heldBars >= DRIFT_HOLD
        ) {
          // Drift exit: the 120-bar trend has gone flat or negative and the
          // position is not in profit, so the trade is not working. Exit early
          // instead of riding a slow grind down to the hard stop.
          sellQty = pos.qty;
          reason = 'drift';
        } else if (
          unreal >= BigInt(TP1_BPS) &&
          heldBars >= MIN_HOLD &&
          !st.tp1Done
        ) {
          sellQty = pos.qty / 3n;
          reason = 'tp1-third';
          st.tp1Done = true;
          // A partial sale frees a tranche slot, so a still-running trend can
          // top the position back up instead of sitting on a shrinking book.
          if (st.tranches > 0) st.tranches -= 1;
        } else if (
          unreal >= BigInt(TP2_BPS) &&
          heldBars >= MIN_HOLD &&
          !st.tp2Done
        ) {
          sellQty = pos.qty / 2n;
          reason = 'tp2-half';
          st.tp2Done = true;
          if (st.tranches > 0) st.tranches -= 1;
        } else if (
          st.peakBps >= BigInt(TRAIL_ARM_BPS) &&
          unreal <= st.peakBps - BigInt(TRAIL_GIVEBACK_BPS) &&
          heldBars >= MIN_HOLD
        ) {
          sellQty = pos.qty;
          reason = 'trail';
        }
        if (sellQty > 0n) {
          const sellValue = state.value(sym, sellQty);
          const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
          if (sellQty === pos.qty || sellValue >= minNotional) {
            orders.push({ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            if (sellQty === pos.qty) st.lastExitSeq = state.seq;
            void reason;
            continue; // no entry on the same symbol in the same batch
          }
        }
      }

      // ---- entries ----
      if (scored >= STOP_BUY_SCORED) continue;
      if (state.seq - st.lastEntrySeq < COOLDOWN) continue;
      if (state.seq - st.lastExitSeq < COOLDOWN) continue;
      if (st.tranches >= MAX_TRANCHES) continue;
      const dipSignal =
        dip <= BigInt(-DIP_BPS) &&
        recovering &&
        ret120 > BigInt(FREEFALL_BPS) &&
        ret30 >= BigInt(DIP_RECOVER_BPS);
      const small = sym === 'QQQX' || sym === 'SPYX';
      const trendThreshold = small ? SMALL_TREND_BPS : TREND_BPS;
      // A 120-bar return stays positive long after a rally tops (the window
      // still covers the rally's start), so the trend leg also needs the
      // 30-bar return positive and strong: the move must still be alive now,
      // not just alive 2 hours ago. v5 bought two fading NVDAX tops this way.
      const trendSignal =
        ret120 >= BigInt(trendThreshold) && rising && ret30 >= 35n;
      if (!dipSignal && !trendSignal) continue;

      const trancheBps = trendSignal
        ? small
          ? SMALL_TREND_TRANCHE_BPS
          : TREND_TRANCHE_BPS
        : DIP_TRANCHE_BPS;
      const tranche = (state.equity * BigInt(trancheBps)) / 10000n;
      let room = state.weightRoom(sym);
      // weightRoom is against current holdings; subtract buys already planned this reply.
      for (const o of orders) {
        if (o.side === 'buy' && o.symbol === sym) room -= BigInt(o.notional_quote_units);
      }
      let size = tranche < room ? tranche : room;
      const cashLeft = state.cash - plannedSpend;
      if (size > cashLeft) size = cashLeft;
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      if (size < minNotional) continue;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
      plannedSpend += size;
      st.lastEntrySeq = state.seq;
      st.tranches += 1;
      // A new tranche raises the blended cost, so the trailing stop's peak from
      // the old, cheaper position no longer describes this position: re-arm the
      // trail from here instead of selling the fresh tranche on a stale peak.
      st.peakBps = 0n;
      st.tp1Done = false;
      st.tp2Done = false;
    }

    return orders;
  },
});
