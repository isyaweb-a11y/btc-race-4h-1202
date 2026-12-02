[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/isyaweb-a11y/btc-race-4h-1202/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/isyaweb-a11y/btc-race-4h-1202/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

# Scalp Ladder — BTC scalp race bot (4h, 1-minute cbBTC bars)

A buy-the-dip scalp bot for the make.fun BTC scalp race on 1-minute Coinbase
Wrapped BTC bars. It buys dips in layers while the trend is up, takes quick
profits, and never sits idle — with a progressively loosening trigger plus a
time-based fallback entry, so it always trades in an uptrend or in a chop.

## Strategy

- **Trend:** EMA(12) over EMA(48) of closes. Layers 1–2 only buy the dip
  while the trend is up; the deepest layer buys any deep dip as value.
- **Dip ladder** vs the rolling 30-bar high: −8 / −14 / −24 bps, sized
  15% / 20% / 25% of equity. Thresholds loosen as the bot sits idle.
- **Momentum entry:** a fresh 30-bar high in an uptrend after 10 idle bars.
- **Fallback entry:** after 50 idle bars buy on any uptick; after 100 idle
  bars buy regardless. Zero-trade is not an option.
- **Regime filter:** no dip or momentum entry while the close is 80 bps or
  more below where it was 60 bars ago.
- **Exits (whole position):** take-profit +30 bps over cost; a stale exit
  sells a position that has not reached its take-profit in 60 bars and is
  roughly at breakeven, so capital is recycled instead of sitting dead.
  The stop, trailing, market and trend-flip exits are deliberately off:
  twelve local grades showed that on the dev window every exit except the
  take-profit sold into weakness and lost money, because dips recover.
- **Deterministic:** only bar data, no clock, no environment, no randomness.

## Dev results (local grade, `grade-local --driver process`)

- Net PnL **+$0.80** on the 24-hour dev window (1,440 bars) — passes the dev gate
- 25 trades, win rate 53.8%, max drawdown 0.52%, 0 rejected orders
- Two executions reproduce the action log byte for byte

For comparison on the same window: buy-and-hold +$25.32, momentum +$19.38,
EMA-cross −$74.32, RSI-Bollinger −$13.57, ADX-momentum −$53.91. The window
rose +2.9% and punished churning; this bot is the only active strategy of
the ones tested that finished positive while trading often.

## Run

`main.ts` is a Node 22 program speaking `agent-fun/bars-replay/v1` through
the vendored `vendor/makefun-bars.ts` shim (byte-identical copy of the kit
SDK). Standard library only.

## Bounty

[BTC scalp race on 1-minute bars — btc-race-4h-20261201-1000](https://make.fun/bounty/btc-race-4h-20261201-1000)
