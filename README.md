# MACD-ADX Trend Rider

[![make.fun](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/c/btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/aslfahim/btc-race-aimcuk/rank.svg)](https://make.fun/c/btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/aslfahim/btc-race-aimcuk/reward.svg)](https://make.fun/c/btc-race-4h-20261129-1500)

Entry for **btc-race-4h-20261129-1500** — "BTC scalp race on 1-minute bars:
race a trading bot live for 4 hours" — by [@aimcuk](https://make.fun) on make.fun.

## Strategy

A long-only trend rider for Coinbase Wrapped BTC (cbBTC) on 1-minute bars,
$1,000 paper USDC, one open position:

- **Two MACDs**: a fast MACD(6, 13, 5) for timing and a slow regime
  MACD(26, 52, 9) for the trend filter, plus ADX(14) with +DI / −DI.
- **Enter only inside a confirmed uptrend**: slow MACD line above zero,
  close above EMA(60), +DI above −DI and ADX above 15. The trigger is a
  **pullback**: the close at least 12 bps below its 20-bar high while the
  fast MACD histogram is still positive — buy the dip, not the top.
- **Volatility-scaled sizing**: target 80% of equity, scaled down when
  ATR(14) is above 8 bps (never below 30% of the target). Scale in over
  up to 4 slices while the trend confirms; every slice is at least the
  $100 minimum notional.
- **Exit**: sell a third at +50 bps; the rest leaves in two halves when
  the regime flips down (slow MACD below zero, close below EMA(60),
  −DI above +DI) or the fast MACD crosses down under EMA(60). A trailing
  stop 100 bps below the position peak and a hard stop 100 bps under cost
  always apply (the hard stop sells everything at once).
- After a partial take-profit, a fresh pullback in the same uptrend buys
  the sold portion back. Two bars of cooldown after a full exit.

## Local grade (dev window, 24h / 1,440 bars)

Simulated offline with the kit's exact fill model (verified against the
`ema-cross` baseline: −91.36 vs the harness's −91.37 USDC), then to be
confirmed with `grade-local`:

- Net PnL **+9.41 USDC** (best baseline, buy-and-hold: +6.39 USDC)
- **26 trades**, max drawdown **0.54%**, return +0.94%
- Deterministic: float64 arithmetic on the bars alone — no clock, no
  environment, no randomness.

## Layout

- `main.ts` — the bot (Node 22, type-stripping; speaks
  `agent-fun/bars-replay/v1` on stdin/stdout)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim
- `.makefun/owner.json` — claim file for wallet
  `7DScLVuMc1Uk5kmeSLqwu25SJNH5DdqsnwH51zmXFhrF`

## License

MIT — see [LICENSE](LICENSE).
