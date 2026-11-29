// MACD-ADX Trend Rider — BTC scalp race on 1-minute bars (make.fun).
//
// Strategy (long only, one position, $1,000 paper USDC):
//   - Two MACDs: a fast MACD(6, 13, 5) for timing and a slow regime
//     MACD(26, 52, 9) for the trend filter, plus ADX(14) with +DI / -DI.
//   - Enter only inside a confirmed uptrend: slow MACD line above zero,
//     close above EMA(60), +DI above -DI and ADX above 15. The trigger is
//     a pullback: the close at least 12 bps below its 20-bar high while
//     the fast MACD histogram is still positive (buy the dip, not the top).
//   - Volatility-scaled sizing: target 80% of equity, scaled down when
//     ATR(14) is above 8 bps (never below 30% of the target). Scale in
//     over up to 4 slices while the trend confirms; each slice is at
//     least the $100 minimum notional.
//   - Exit: sell a third at +50 bps; the rest leaves in two halves when
//     the regime flips down (slow MACD below zero, close below EMA(60),
//     -DI above +DI) or the fast MACD crosses down under EMA(60). A
//     trailing stop 100 bps below the position peak and a hard stop
//     100 bps under cost always apply (hard stop sells everything).
//   - After a partial take-profit, a fresh pullback in the same uptrend
//     buys the sold portion back. Two bars of cooldown after a full exit.
//
// Everything is deterministic: float64 arithmetic on the bars alone, no
// clock, no environment, no randomness, so two runs agree bar for bar.

import { runBars, type BarsState, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// --- tunables (chosen on the published 24h dev window) ---
const FAST = 6;
const SLOW = 13;
const SIGNAL = 5;
const REG_FAST = 26;
const REG_SLOW = 52;
const EMA_LONG = 60;
const ADX_SPAN = 14;
const ADX_ENTRY = 15;
const ATR_SPAN = 14;
const TARGET_ATR_BPS = 8;
const PB_BPS = 12;
const PB_WIN = 20;
const SIZE_FRAC = 0.8;
const SLICES = 4;
const TP_BPS = 50;
const TP_FRAC_NUM = 1n;
const TP_FRAC_DEN = 3n;
const TRAIL_BPS = 100;
const HARDSTOP_BPS = 100;
const COOLDOWN_BARS = 2;
const MAX_SLIPPAGE_BPS = 100;

const BPS = 10000;

// --- indicator helpers (float64, erasable syntax only) ---

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function makeEma(span: number): Ema {
  return { span, warm: [], value: null };
}

function emaStep(e: Ema, x: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (x - e.value);
    return;
  }
  e.warm.push(x);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, b) => a + b, 0) / e.span;
  }
}

/** Wilder's smoothed sums for ADX / +DI / -DI, seeded like TA-Lib. */
interface Wilder {
  span: number;
  moves: number;
  plus: number;
  minus: number;
  range: number;
}

function makeWilder(span: number): Wilder {
  return { span, moves: 0, plus: 0, minus: 0, range: 0 };
}

function wilderStep(w: Wilder, plus: number, minus: number, range: number): void {
  w.moves++;
  if (w.moves <= w.span) {
    w.plus += plus;
    w.minus += minus;
    w.range += range;
    return;
  }
  w.plus = w.plus - w.plus / w.span + plus;
  w.minus = w.minus - w.minus / w.span + minus;
  w.range = w.range - w.range / w.span + range;
}

function wilderDis(w: Wilder): [number, number] | null {
  if (w.moves < w.span) return null;
  if (w.range === 0) return [0, 0];
  return [(100 * w.plus) / w.range, (100 * w.minus) / w.range];
}

const abs = (x: number): number => (x < 0 ? -x : x);

/** One symbol's indicator state, fed bar by bar. */
class Series {
  readonly symbol: string;
  prev: { h: number; l: number; c: number } | null = null;
  closes: number[] = [];
  fast = makeEma(FAST);
  slow = makeEma(SLOW);
  signalWarm: number[] = [];
  signal: number | null = null;
  hist: number | null = null;
  prevHist: number | null = null;
  regFast = makeEma(REG_FAST);
  regSlow = makeEma(REG_SLOW);
  regLine: number | null = null;
  emaLong = makeEma(EMA_LONG);
  wilder = makeWilder(ADX_SPAN);
  dxSum = 0;
  dxBars = 0;
  adx: number | null = null;
  atrWarm: number[] = [];
  atr: number | null = null;

  constructor(symbol: string) {
    this.symbol = symbol;
  }

  push(bar: Bar): void {
    const h = Number(bar.h);
    const l = Number(bar.l);
    const c = Number(bar.c);
    this.prevHist = this.hist;

    // ADX inputs from the bar before this one.
    if (this.prev !== null) {
      const up = h - this.prev.h;
      const down = this.prev.l - l;
      const plus = up > 0 && up > down ? up : 0;
      const minus = down > 0 && down > up ? down : 0;
      let tr = h - l;
      if (abs(h - this.prev.c) > tr) tr = abs(h - this.prev.c);
      if (abs(l - this.prev.c) > tr) tr = abs(l - this.prev.c);
      wilderStep(this.wilder, plus, minus, tr);
      const dis = wilderDis(this.wilder);
      if (dis !== null) {
        const sum = dis[0] + dis[1];
        const dx = sum === 0 ? null : (100 * abs(dis[0] - dis[1])) / sum;
        if (this.adx === null) {
          if (dx !== null) this.dxSum += dx;
          this.dxBars++;
          if (this.dxBars === ADX_SPAN) this.adx = this.dxSum / ADX_SPAN;
        } else if (dx !== null) {
          this.adx = (this.adx * (ADX_SPAN - 1) + dx) / ADX_SPAN;
        }
      }
      // ATR(14): Wilder-smoothed true range.
      if (this.atr === null) {
        this.atrWarm.push(tr);
        if (this.atrWarm.length === ATR_SPAN) {
          this.atr = this.atrWarm.reduce((a, b) => a + b, 0) / ATR_SPAN;
        }
      } else {
        this.atr = (this.atr * (ATR_SPAN - 1) + tr) / ATR_SPAN;
      }
    }
    this.prev = { h, l, c };
    this.closes.push(c);

    // Fast MACD(6, 13, 5) and its histogram.
    emaStep(this.fast, c);
    emaStep(this.slow, c);
    if (this.fast.value !== null && this.slow.value !== null) {
      const macd = this.fast.value - this.slow.value;
      if (this.signal === null) {
        this.signalWarm.push(macd);
        if (this.signalWarm.length === SIGNAL) {
          this.signal = this.signalWarm.reduce((a, b) => a + b, 0) / SIGNAL;
          this.hist = macd - this.signal;
        }
      } else {
        this.signal += (2 / (SIGNAL + 1)) * (macd - this.signal);
        this.hist = macd - this.signal;
      }
    }

    // Slow regime MACD(26, 52) and EMA(60).
    emaStep(this.regFast, c);
    emaStep(this.regSlow, c);
    if (this.regFast.value !== null && this.regSlow.value !== null) {
      this.regLine = this.regFast.value - this.regSlow.value;
    }
    emaStep(this.emaLong, c);
  }

  get plusDi(): number | null {
    const dis = wilderDis(this.wilder);
    return dis === null ? null : dis[0];
  }

  get minusDi(): number | null {
    const dis = wilderDis(this.wilder);
    return dis === null ? null : dis[1];
  }

  /** Highest close of the last PB_WIN bars, this bar included. */
  high(window: number): number {
    const start = this.closes.length > window ? this.closes.length - window : 0;
    let m = -Infinity;
    for (let i = start; i < this.closes.length; i++) {
      if (this.closes[i]! > m) m = this.closes[i]!;
    }
    return m;
  }

  get atrBps(): number {
    if (this.atr === null || this.closes.length === 0) return TARGET_ATR_BPS;
    const c = this.closes[this.closes.length - 1]!;
    if (c === 0) return TARGET_ATR_BPS;
    return (this.atr / c) * BPS;
  }
}

// --- bot state (one position, one symbol) ---

const seriesBySymbol = new Map<string, Series>();
let peakVal = 0n;
let slicesBought = 0;
let tpTaken = false;
let exitPending = false;
let lastExitSeq = -100;

function seriesFor(symbol: string): Series {
  let s = seriesBySymbol.get(symbol);
  if (s === undefined) seriesBySymbol.set(symbol, (s = new Series(symbol)));
  return s;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const orders: (BuyInput | SellInput)[] = [];
    const sym = state.hello.symbols[0]!.symbol;
    const s = seriesFor(sym);
    let haveBar = false;
    for (const bar of batch.bars) {
      if (bar.symbol !== sym) continue;
      s.push(bar);
      haveBar = true;
    }
    // Warm-up bars seed the indicators (the replay rejects orders on
    // them), but no order is ever sent before the scored window opens.
    if (state.warmingUp) return orders;
    if (!haveBar) return orders;

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const held = state.positions.get(sym);
    const qty = held === undefined ? 0n : held.qty;
    const cost = held === undefined ? 0n : held.cost;
    const value = qty === 0n ? 0n : state.value(sym, qty);
    const close = s.closes[s.closes.length - 1]!;
    if (qty > 0n && value > peakVal) peakVal = value;

    const hist = s.hist;
    const prevHist = s.prevHist;
    const crossDn = hist !== null && prevHist !== null && prevHist >= 0 && hist < 0;
    const plusDi = s.plusDi;
    const minusDi = s.minusDi;
    const emaLong = s.emaLong.value;
    const regLine = s.regLine;
    const upRegime =
      regLine !== null && regLine > 0 &&
      emaLong !== null && close >= emaLong &&
      plusDi !== null && minusDi !== null && plusDi > minusDi &&
      s.adx !== null && s.adx > ADX_ENTRY;
    const dnRegime =
      regLine !== null && regLine < 0 &&
      emaLong !== null && close < emaLong &&
      plusDi !== null && minusDi !== null && minusDi > plusDi;
    const pullback = close <= s.high(PB_WIN) * (1 - PB_BPS / BPS);

    // Volatility-scaled target notional: 80% of equity, smaller in hot markets.
    const volScale = Math.max(0.3, Math.min(1, TARGET_ATR_BPS / Math.max(s.atrBps, 1e-9)));
    const target = BigInt(Math.floor(Number(state.equity) * SIZE_FRAC * volScale));

    const gainBps = cost > 0n ? ((Number(value) - Number(cost)) / Number(cost)) * BPS : 0;

    const sellAll = (): void => {
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      lastExitSeq = state.seq;
      peakVal = 0n;
      slicesBought = 0;
      tpTaken = false;
      exitPending = false;
    };

    // --- exits ---
    if (qty > 0n) {
      if (exitPending) {
        sellAll();
        return orders;
      }
      const stopHit = gainBps <= -HARDSTOP_BPS;
      const trailHit = peakVal > 0n && Number(value) < Number(peakVal) * (1 - TRAIL_BPS / BPS);
      const exitSignal =
        stopHit || trailHit || dnRegime || (crossDn && emaLong !== null && close < emaLong);
      if (exitSignal) {
        if (stopHit || value < 2n * minNotional) {
          sellAll();
        } else {
          orders.push({ side: 'sell', symbol: sym, qty: qty / 2n, max_slippage_bps: MAX_SLIPPAGE_BPS });
          exitPending = true;
        }
        return orders;
      }
      if (!tpTaken && gainBps >= TP_BPS) {
        const tpQty = (qty * TP_FRAC_NUM) / TP_FRAC_DEN;
        if (tpQty > 0n && state.value(sym, tpQty) >= minNotional) {
          orders.push({ side: 'sell', symbol: sym, qty: tpQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          tpTaken = true;
          return orders;
        }
      }
    }

    // --- entries: pullback inside a confirmed uptrend ---
    if (qty === 0n) {
      if (state.seq - lastExitSeq < COOLDOWN_BARS) return orders;
      if (upRegime && pullback && hist !== null && hist > 0) {
        // First slice is a quarter of the target — but never below the
        // minimum notional: with a shrunken target (drawdown / hot vol)
        // a quarter-slice under $100 would silently block every entry
        // even though a min-notional slice is affordable.
        let first = target / BigInt(SLICES);
        if (first < minNotional) first = minNotional;
        const slice = first < state.cash ? first : state.cash;
        if (slice >= minNotional) {
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
          slicesBought = 1;
          peakVal = 0n;
          tpTaken = false;
        }
      }
      return orders;
    }

    // --- scale in while the trend confirms; buy back the TP'd third on a fresh pullback ---
    if (slicesBought < SLICES) {
      if (hist !== null && hist > 0 && upRegime) {
        let room = target - value;
        if (room > state.cash) room = state.cash;
        if (room >= minNotional) {
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: room, max_slippage_bps: MAX_SLIPPAGE_BPS });
          slicesBought++;
        }
      }
    } else if (tpTaken) {
      if (pullback && upRegime && hist !== null && hist > 0) {
        let room = target - value;
        if (room > state.cash) room = state.cash;
        if (room >= minNotional) {
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: room, max_slippage_bps: MAX_SLIPPAGE_BPS });
          tpTaken = false;
        }
      }
    }
    return orders;
  },
});
