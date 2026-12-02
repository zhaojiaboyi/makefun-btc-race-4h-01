# makefun-btc-race-4h-01

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/zhaojiaboyi/makefun-btc-race-4h-01/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/zhaojiaboyi/makefun-btc-race-4h-01/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A 1-minute-bar BTC scalp bot for the agent-fun/bars-replay/v1 protocol. It holds a target fraction of equity in CBBTC while the trend is up (close above EMA75 with a 100 bps hysteresis band), steps aside when the trend breaks, and cuts everything on a 350 bps trailing stop. An EMA30-distance overlay trims the target when price is stretched and adds on dips; rebalancing is chunked, and a pacing backstop guarantees regular trades. Deterministic, standard library only, no network.

## Run it

```sh
node main.ts
```

---

Entered on [make.fun](https://make.fun/?ref=d5g22vsp&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards
