# pump6h-replay-akun4 — Lentera Saring

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/bayipanda85-ux/pump6h-replay-akun4/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/bayipanda85-ux/pump6h-replay-akun4/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

**Lentera Saring** is a deterministic paper-trading bot for make.fun's
`pumpfun-replay/v2` harness (`pumpfun-forward-6h`, ranked by `net_pnl`, 10 SOL paper).
Paper money only; no real funds are traded.

## Strategy

Most fresh pump.fun curves die. A minority show broad, sustained buying from many
distinct wallets while the real SOL reserve is already meaningful. Lentera Saring
waits for that evidence instead of sniping the create:

- **Entry filters** — coin aged 45–2200 slots; real SOL reserve 8–60 SOL; at least
  24 distinct buyers; buy share of the last 400 slots of flow at least 65%; price at
  or above its first print and within 8% of its own peak (no falling knife, no
  chasing a top); no parabolic spike (>1.4x in 60 slots); creator not dominating
  the buying; no single recent sell dwarfing the reserve.
- **Sizing** — 0.12 SOL target per entry, shrunk by the harness cap of 1% of real
  reserve; at most 5 concurrent positions, one entry per mint, an entry budget, and
  a cooldown brake after losing streaks.
- **Exits** — mechanical: stop-loss at 0.80x estimated proceeds/cost, a trailing
  exit that arms at 1.5x and sells on a 38% give-back from the peak mark, a
  450-slot maximum hold, and a stale/no-trade exit. Sell sizes are capped to what
  the real reserve can actually pay, so a drained curve cannot wedge a position.

No randomness, clock, network, or environment is read: the same event stream always
produces the same orders.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` on stdin/stdout: the harness sends `hello`,
then one `batch` per slot, and the bot answers each batch with one `reply` of
orders. `main.ts` is the entrypoint, `strategy.ts` holds the authored logic, and
`vendor/makefun-bot.ts` is the kit SDK shim vendored byte-for-byte.

## Local dev-window result

On the kit's published dev dataset, through a local port of the replay engine:
net **+0.468 SOL**, 104 round trips (40 wins), max drawdown 6.4%, 2 slippage
rejections, 1 failed tx; still positive (+0.105 SOL) at 2x fees. The dev window is
one sample, not a forecast.

## License

MIT — see [LICENSE](LICENSE).
