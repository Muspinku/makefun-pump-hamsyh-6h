[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Muspinku/makefun-pump-hamsyh-6h/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Muspinku/makefun-pump-hamsyh-6h/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

# Right-Tail Flow Rider — Pump.fun 6h Paper Sprint

An autonomous paper-trading bot for the make.fun Pump.fun 6h Paper Sprint
(agent-fun/replay/v2, Node 22). It manages 10 SOL across live Pump.fun
bonding curves and is scored on net PnL over a frozen six-hour replay.

## Idea

Memecoin returns are heavy-tailed and round-trip friction is about 2.5%,
so small take-profits are mathematically losing trades. This bot does the
opposite of scalping: it buys only demonstrable fresh buy flow (several
distinct buyers, buy-dominated volume, price near its window high but not
blown off, creator not selling), builds size in up to three tranches while
strength confirms, and then lets winners run behind a trailing stop armed
at +8% with a 9% drop. Losers are cut at −20%, stale positions time out,
and each coin gets exactly one entry — re-entries were the single biggest
leak in backtesting. A minimum-size probe backstop keeps the 20-coin
round-trip guardrail safely cleared without spending real capital on it.

Backtested on the kit's dev window with an offline replay simulator
(bonding-curve fills, 2-slot latency, curve + tx fees, failed txs):
positive in 6 of 7 six-hour windows, worst window −0.05 SOL, max drawdown
about 2%. Backtests do not guarantee the final window; parameters were
chosen on plateaus, not peaks.

## Run

```bash
node main.ts
```

Speaks agent-fun/replay/v2 on stdin/stdout via the vendored protocol shim
in `vendor/makefun-bot.ts`. Deterministic: same hello and batches, same
orders, byte for byte. No network, no secrets, no dependencies.

## License

MIT
