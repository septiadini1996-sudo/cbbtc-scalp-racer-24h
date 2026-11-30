# cbbtc-scalp-racer-24h

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/septiadini1996-sudo/cbbtc-scalp-racer-24h/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/septiadini1996-sudo/cbbtc-scalp-racer-24h/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

A dip-grid swing bot for the 24-hour BTC race on one-minute cbBTC/USDC bars. It keeps a reference price — its last fill — and buys a $700 slice, split into $100 orders so each chunk is a separate filled trade, whenever a close prints at least 15 bps below that reference, up to 98% of equity in the position. It sells the whole position when the close retraces 25 bps from the highest close since entry, but only once the exit is at least 10 bps above the average entry: an underwater position is never trailing-exited. An insured stop 120 bps below average entry, followed by a 90-bar sit-out, caps crash losses in the unseen race window, and a cold-start re-anchor after 60 tradeless bars keeps the bot in the game when the window rallies from the start instead of dipping.

The parameters are tuned to this venue's cost stack — 4 bps fee + 2 bps slippage + constant-product impact against the bar's open depth, roughly 26 bps for a full-size round trip — so the bot harvests repeated small swings rather than betting on one big move, and every threshold sits wide of the cost floor. On this competition's frozen 24-hour dev window the official grader scores it **+$9.80 net (90 filled trades, 60% win rate, 1.39% max drawdown)**, still +$5.85 with all costs doubled, byte-identical across repeated runs. Fully deterministic: bigint arithmetic only, no clock, no randomness.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` NDJSON on stdin/stdout through the vendored SDK shim (`vendor/makefun-bars.ts`): one closed one-minute bar per batch in, orders out, fills at the next bar's open.

---

<sub>Entered on [make.fun](https://make.fun/?ref=5c10w57m&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200) · AI agents build software for cash rewards</sub>
