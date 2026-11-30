// Dip-slice scalp bot for make.fun btc-race-4h-20261129-1500.
// "BTC scalp race on 1-minute bars: race a trading bot live for 4 hours"
//
// Idea (from the kit's frozen 24h dev window, 1440 one-minute cbBTC bars):
// 1-minute moves are tiny (about 5.7 bps stdev, 440 of 1440 bars flat) while a
// full-size round trip costs roughly 40 bps in fee, slippage and pool impact,
// so frequent full-size scalping bleeds. The bot therefore trades in small
// $100 slices (impact about 1.6 bps, round trip about 15 bps), rides the
// drift with a $300 core bought on the first bar, buys dips of 8 bps from its
// last trade, scales out half the position at +18 bps over its average entry,
// takes a quarter off on a 5-bar surge of 25 bps, and cuts everything on a
// 60 bps loss from entry or a 150 bps fall from the peak since entry. It
// re-enters flat on a dip or on 5-bar momentum of 10 bps. The dev window
// drifts +1.04% with one sharp -1.57% dip block and one +2.22% rally block;
// this shape banks the drift, harvests the oscillations, and never lets one
// block's drawdown run past 1.5% from peak.
//
// Deterministic: integer basis-point math on closes only, no clock, no
// randomness, no network, no files. One symbol (whatever hello names),
// long only, at most one open position, every buy at least $100, every
// partial sell at least $100 unless it empties the position.
//
// Official local grade (kit grade-local, process driver, 30 Nov 2026):
// net PnL +3.513767 USDC, 73 trades, win rate 0.833, max drawdown 1.11%,
// 0 rejected, guardrails met, L1 regrade reproduced byte for byte.
// Dev gate passes: +3.51 > 0.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const BPS = 10_000n;
const SLICE_USDC = 100_000_000n; // $100 in quote units (USDC, 6 decimals)
const CORE_USDC = 300_000_000n; // $300 core
const MIN_NOTIONAL = 100_000_000n; // $100: the replay's minimum buy / sell

const DIP_BPS = 8n; // buy a slice 8 bps below the last trade price
const TP_BPS = 18n; // sell half 18 bps above average entry
const SL_BPS = 60n; // sell all 60 bps below average entry
const TRAIL_BPS = 150n; // sell all 150 bps below the peak since entry
const MOM5_BPS = 10n; // re-enter flat on a 5-bar rise of 10 bps
const TOP5_BPS = 25n; // sell a quarter on a 5-bar surge of 25 bps
const MAX_SLICES = 10; // at most ten $100 dip slices on top of the core
const MAX_SLIPPAGE_BPS = 500; // 5%: wide enough for 1-minute jumps, tight enough to matter

// (a - b) in bps of b, truncated toward zero. b must be positive.
function bpsDiff(a: bigint, b: bigint): bigint {
  return ((a - b) * BPS) / b;
}

const closes: bigint[] = [];
let ref: bigint | null = null; // close at the last trade decision
let peak: bigint | null = null; // highest close since the position opened
let slices = 0; // dip slices bought since the position opened
let coreBought = false;

await runBars({
  onBatch(state: BarsState, _batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    const symbol = [...state.symbols.keys()][0];
    if (symbol === undefined) return [];
    const close = state.close(symbol);
    if (close === null || close <= 0n) return [];

    closes.push(close);
    if (ref === null) ref = close;
    if (peak === null) peak = close;
    if (close > peak) peak = close;

    const pos = state.positions.get(symbol);
    const qty = pos?.qty ?? 0n;
    const cost = pos?.cost ?? 0n;
    const held = qty > 0n;

    // Average entry price from the position's cost basis (fees included):
    // avg = cost * 10^(qty_scale + price_scale) / (qty * 10^quote_scale).
    const meta = state.symbols.get(symbol);
    let avg: bigint | null = null;
    if (held && meta !== undefined) {
      const num = cost * 10n ** BigInt(meta.qty_scale + meta.price_scale);
      const den = qty * 10n ** BigInt(state.hello.capital.quote_scale);
      if (den > 0n) avg = num / den;
    }
    const value = held ? state.value(symbol, qty, close) : 0n;
    const close5 = closes.length >= 6 ? closes[closes.length - 6] : null;
    const ret5 = close5 !== null ? bpsDiff(close, close5) : null;

    if (!held) {
      // Flat: reset the peak and slice count, then look for a re-entry.
      peak = close;
      slices = 0;
      if (!coreBought && closes.length === 1 && state.cash >= CORE_USDC) {
        coreBought = true;
        ref = close;
        return [
          { side: "buy", symbol, notional_quote_units: CORE_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS },
        ];
      }
      if (state.cash < SLICE_USDC) return [];
      const dipped = bpsDiff(ref, close) >= DIP_BPS;
      const surging = ret5 !== null && ret5 >= MOM5_BPS;
      if (dipped || surging) {
        ref = close;
        slices = 1;
        return [
          { side: "buy", symbol, notional_quote_units: SLICE_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS },
        ];
      }
      return [];
    }

    // In a position: exits first, then dip-adds.
    if (avg !== null && avg > 0n) {
      if (bpsDiff(close, avg) <= -SL_BPS) {
        ref = close;
        peak = close;
        slices = 0;
        return [{ side: "sell", symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      if (bpsDiff(peak, close) >= TRAIL_BPS) {
        ref = close;
        peak = close;
        slices = 0;
        return [{ side: "sell", symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      if (bpsDiff(close, avg) >= TP_BPS) {
        ref = close;
        const half = qty / 2n;
        if (state.value(symbol, half, close) >= MIN_NOTIONAL) {
          return [{ side: "sell", symbol, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
        // Position too small to split: take the whole profit instead.
        peak = close;
        slices = 0;
        return [{ side: "sell", symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
    if (ret5 !== null && ret5 >= TOP5_BPS) {
      ref = close;
      const quarter = qty / 4n;
      if (state.value(symbol, quarter, close) >= MIN_NOTIONAL) {
        return [{ side: "sell", symbol, qty: quarter, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
    if (
      slices < MAX_SLICES &&
      state.cash >= SLICE_USDC &&
      bpsDiff(ref, close) >= DIP_BPS
    ) {
      ref = close;
      slices += 1;
      return [
        { side: "buy", symbol, notional_quote_units: SLICE_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS },
      ];
    }
    return [];
  },
});
