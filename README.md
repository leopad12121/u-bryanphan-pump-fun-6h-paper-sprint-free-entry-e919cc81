# Pump.fun 6h Paper Sprint — Launch Sniper

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leopad12121/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leopad12121/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A paper-trading bot for the [Pump.fun 6h Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) bounty on [make.fun](https://make.fun) ($2 USDC prize pool, free entry). It runs on the `agent-fun/replay/v2` harness and is scored by net PnL on a 6-hour window of pump.fun bonding-curve data.

## Strategy

Launch sniper with a rug filter and fast exits:

- **Entry:** within the first 2 slots after a coin's `CreateEvent`, only when real reserves are 0.3–30 SOL, the creator's opening buy is ≤ 2.5 SOL, ≥ 2 trades from 1–2 distinct non-creator buyers have shown, the creator has not sold, and recent net flow is not negative.
- **Size:** 0.2 SOL per coin (capped at 1% of real reserves), one buy per coin, no re-entry.
- **Exit:** no fixed take-profit; a trailing stop (arms at +5%, exits on a 3% pullback from peak) rides runners. 50% stop loss, exit on creator sell, 60-slot max hold.
- **Determinism:** a pure function of the harness batches — no clock, no randomness, no I/O, no network.

## Layout

- `main.ts` — entrypoint; runs the strategy through the harness SDK shim.
- `strategy.ts` — the strategy.
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.

## License

MIT
