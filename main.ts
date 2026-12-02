// btc-race-4h scalp bot: agent-fun/bars-replay/v1, one symbol (CBBTC), long only.
//
// Strategy: hold a target fraction of equity in CBBTC while the 1-minute trend
// is up (close above EMA75, with a 100 bps hysteresis band on the way down),
// step aside when the trend breaks, and cut everything on a 350 bps trailing
// stop from the peak close since entry. An EMA30-distance overlay trims the
// target when price is stretched far above its short average and adds when it
// dips below. Rebalancing is chunked ($200 steps) and a pacing backstop forces
// a small trade whenever no fill has landed for several bars, so any 240-bar
// window sees well over 20 trades. Everything is a pure function of the bars
// and fills received: no clock, no randomness, no network, no files.

import * as fs from "node:fs";

const PROTOCOL = "agent-fun/bars-replay/v1";

// --- strategy constants -------------------------------------------------------
const EMA_TREND_N = 75; // trend filter
const EMA_FAST_N = 30; // overlay reference
const HYST_BPS = 100; // trend flips down only 100 bps below the trend EMA
const BASE_FRAC = 0.9; // target exposure while the trend is up
const OVER_BPS = 35; // stretched above EMA30: trim target
const UNDER_BPS = -25; // dipped below EMA30: add to target
const ADJ_FRAC = 0.1; // overlay adjustment to the target fraction
const TRAIL_BPS = 350; // crash stop: exit all this far below the peak close
const BAND_USDC = 100; // rebalance when the gap to target reaches this
const CHUNK_USDC = 200; // most one rebalancing order moves
const PACE_SOFT = 7; // bars since last fill: nudge toward target
const PACE_HARD = 9; // bars since last fill: trade unconditionally
const MICRO_HOLD = 3; // bars a pacing micro-buy is held while flat/down
const MY_WARMUP = 10; // bars of indicator history before the first order
const MAX_SLIPPAGE_BPS = 250;

interface SymbolInfo {
  symbol: string;
  priceScale: number;
  qtyScale: number;
}

interface Order {
  side: string;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

// --- synchronous line reader over stdin --------------------------------------
function makeLineReader(): () => string | null {
  const chunk = Buffer.alloc(65536);
  let buf = "";
  let eof = false;
  return () => {
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        return line.endsWith("\r") ? line.slice(0, -1) : line;
      }
      if (eof) {
        if (buf.length === 0) return null;
        const line = buf;
        buf = "";
        return line.endsWith("\r") ? line.slice(0, -1) : line;
      }
      const n = fs.readSync(0, chunk, 0, chunk.length, null);
      if (n === 0) {
        eof = true;
      } else {
        buf += chunk.toString("utf8", 0, n);
      }
    }
  };
}

function send(line: string): void {
  fs.writeSync(1, line + "\n");
}

// --- bot state -----------------------------------------------------------------
let sym: SymbolInfo | null = null;
let quoteScale = 6;
let minNotional = 100000000n; // 100 USDC in quote units, refined from hello
let warmupBars = 0;
let orderSeq = 0;

let emaTrend: number | null = null;
let emaFast: number | null = null;
let trendUp = false;
let stopped = false;
let peakClose: number | null = null;
let sinceFill = 0;
let microUntil = -1;
let barsSeen = 0;

function emaStep(prev: number | null, value: number, n: number): number {
  if (prev === null) return value;
  const k = 2 / (n + 1);
  return value * k + prev * (1 - k);
}

// value of qty (raw token units) at raw price, in quote units (exact integer math)
function valueQuoteUnits(qty: bigint, priceRaw: bigint): bigint {
  if (sym === null) return 0n;
  const num = qty * priceRaw * 10n ** BigInt(quoteScale);
  const den = 10n ** BigInt(sym.qtyScale + sym.priceScale);
  return num / den;
}

// raw token qty worth at least `usdc` quote units at raw price (ceiling, so a
// sell of this qty is worth >= usdc at the latest close and clears the
// minimum-notional check; a floored qty lands a hair under and is rejected)
function qtyForQuote(usdc: bigint, priceRaw: bigint): bigint {
  if (sym === null || priceRaw === 0n) return 0n;
  const num = usdc * 10n ** BigInt(sym.qtyScale + sym.priceScale);
  const den = priceRaw * 10n ** BigInt(quoteScale);
  return (num + den - 1n) / den;
}

function nextClientId(): string {
  orderSeq += 1;
  return "o" + orderSeq;
}

function buyOrder(notional: bigint): Order {
  return {
    side: "buy",
    client_id: nextClientId(),
    symbol: sym === null ? "" : sym.symbol,
    notional_quote_units: notional.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function sellOrder(qty: bigint): Order {
  return {
    side: "sell",
    client_id: nextClientId(),
    symbol: sym === null ? "" : sym.symbol,
    qty: qty.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

// Decide the orders for one batch. `bar` is this batch's bar for our symbol
// (null when the minute has none), `cash`/`qty`/`equity` come from the batch
// account, all in raw integer units.
function decide(seq: number, bar: any, cash: bigint, qty: bigint, equity: bigint): Order[] {
  if (sym === null || bar === null) return [];
  if (seq < warmupBars || barsSeen <= MY_WARMUP) return [];

  const closeRaw = BigInt(bar.c);
  const close = Number(closeRaw); // raw prices are ~1e9, exact in a double
  const posVal = valueQuoteUnits(qty, closeRaw);
  const usdc = (x: number): bigint => BigInt(Math.round(x * 10 ** quoteScale));

  // micro position: sell it back unless the trend turned up meanwhile
  if (microUntil >= 0 && seq >= microUntil) {
    microUntil = -1;
    if (!trendUp && qty > 0n) return [sellOrder(qty)];
  }

  // crash stop: trailing stop from the peak close since the position opened
  if (qty > 0n && peakClose !== null && close < peakClose * (1 - TRAIL_BPS / 10000)) {
    stopped = true;
    trendUp = false;
    microUntil = -1;
    return [sellOrder(qty)];
  }

  // target fraction of equity to hold
  let targetFrac = 0;
  if (trendUp && !stopped) {
    targetFrac = BASE_FRAC;
    if (emaFast !== null) {
      const distBps = (close / emaFast - 1) * 10000;
      if (distBps >= OVER_BPS) targetFrac = Math.max(0.4, targetFrac - ADJ_FRAC);
      else if (distBps <= UNDER_BPS) targetFrac = Math.min(0.95, targetFrac + ADJ_FRAC);
    }
  }
  const targetVal = (equity * BigInt(Math.round(targetFrac * 10000))) / 10000n;
  const gap = targetVal - posVal;

  // chunked rebalancing toward the target
  if (gap >= usdc(BAND_USDC) && cash >= minNotional) {
    let amt = gap < usdc(CHUNK_USDC) ? gap : usdc(CHUNK_USDC);
    if (amt > cash) amt = cash;
    if (amt >= minNotional) return [buyOrder(amt)];
  } else if (gap <= -usdc(BAND_USDC) && qty > 0n) {
    let sellVal = -gap < usdc(CHUNK_USDC) ? -gap : usdc(CHUNK_USDC);
    if (sellVal > posVal) sellVal = posVal;
    if (sellVal >= minNotional || sellVal === posVal) {
      const q = sellVal === posVal ? qty : qtyForQuote(sellVal, closeRaw);
      if (q > 0n) return [sellOrder(q > qty ? qty : q)];
    }
  }

  // soft pacing: nudge $100 toward the target
  if (sinceFill >= PACE_SOFT) {
    if (gap > usdc(20) && cash >= minNotional) return [buyOrder(minNotional)];
    if (gap < -usdc(20) && posVal >= usdc(200)) {
      const q = qtyForQuote(minNotional, closeRaw);
      if (q > 0n) return [sellOrder(q > qty ? qty : q)];
    }
  }

  // hard pacing: guarantee regular activity whatever the signals say; when
  // holding, pick the direction the short average favours (trim into strength,
  // add on a dip) instead of fighting the position
  if (sinceFill >= PACE_HARD) {
    if (qty === 0n && cash >= minNotional) {
      microUntil = seq + MICRO_HOLD;
      return [buyOrder(minNotional)];
    }
    const distBps = emaFast === null ? 0 : (close / emaFast - 1) * 10000;
    if (posVal >= usdc(300) && distBps >= 0) {
      const q = qtyForQuote(minNotional, closeRaw);
      if (q > 0n) return [sellOrder(q > qty ? qty : q)];
    }
    if (cash >= minNotional) return [buyOrder(minNotional)];
    if (posVal >= usdc(300)) {
      const q = qtyForQuote(minNotional, closeRaw);
      if (q > 0n) return [sellOrder(q > qty ? qty : q)];
    }
    if (qty > 0n) return [sellOrder(qty)];
  }

  return [];
}

function main(): void {
  const readLine = makeLineReader();
  let line: string | null;
  while ((line = readLine()) !== null) {
    if (line.trim() === "") continue;
    const msg = JSON.parse(line);
    if (msg.type === "hello") {
      if (msg.protocol !== PROTOCOL) return;
      const s = msg.symbols[0];
      sym = { symbol: s.symbol, priceScale: s.price_scale, qtyScale: s.qty_scale };
      quoteScale = msg.capital.quote_scale;
      minNotional = BigInt(msg.fees.min_notional_quote_units);
      warmupBars = typeof msg.warmup_bars === "number" ? msg.warmup_bars : 0;
    } else if (msg.type === "batch") {
      // account snapshot for this batch
      const cash = BigInt(msg.account.cash_quote_units);
      const equity = BigInt(msg.account.equity_quote_units);
      let qty = 0n;
      for (const p of msg.account.positions) {
        if (sym !== null && p.symbol === sym.symbol) qty = BigInt(p.qty);
      }
      // pacing clock: reset when one of our orders filled
      let filled = false;
      for (const f of msg.fills) {
        if (f.status === "filled") filled = true;
      }
      sinceFill = filled ? 0 : sinceFill + 1;

      // indicators from this batch's bar for our symbol
      let bar: any = null;
      for (const b of msg.bars) {
        if (sym !== null && b.symbol === sym.symbol) bar = b;
      }
      if (bar !== null) {
        barsSeen += 1;
        const close = Number(BigInt(bar.c));
        emaTrend = emaStep(emaTrend, close, EMA_TREND_N);
        emaFast = emaStep(emaFast, close, EMA_FAST_N);
        if (close > emaTrend) {
          trendUp = true;
          stopped = false;
        } else if (close < emaTrend * (1 - HYST_BPS / 10000)) {
          trendUp = false;
        }
        if (qty > 0n) {
          peakClose = peakClose === null ? close : Math.max(peakClose, close);
        } else {
          peakClose = null;
        }
      }

      const orders = decide(msg.seq, bar, cash, qty, equity);
      send(JSON.stringify({ type: "reply", seq: msg.seq, orders }));
    } else if (msg.type === "done") {
      return;
    }
  }
}

main();
