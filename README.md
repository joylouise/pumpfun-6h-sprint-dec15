# Second Wind — Pump.fun 6H Paper Sprint (Dec 15) bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/joylouise/pumpfun-6h-sprint-dec15/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/joylouise/pumpfun-6h-sprint-dec15/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the make.fun bounty
[Pump.fun 6H Paper Sprint (Dec 15): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815),
built on the `pumpfun-replay/v2` harness and ranked by net PnL on a future
6-hour pump.fun replay window. Paper money only; no real funds are traded.

## Strategy

On pump.fun most coins die, and fees (~1.25% per side plus transaction fees,
with ~2% of transactions failing) punish activity — so this bot trades rarely
and selectively:

- **Entry — mature-runner filter.** Buy only coins that already show a real
  crowd: real SOL reserve at least 25 SOL, net inflow of at least 15 SOL over
  the last 60 slots, at least 5 distinct buyers in that window, price up at
  least 30% over the window and still within 15% of its window high, and at
  least 300 slots old so the first dump wave has passed.
- **Sizing.** First stake 0.7 SOL (capped at 1% of the coin's real reserve).
  Pyramid adds of 0.6 SOL only while the position is winning and inflow stays
  strong, up to 2.4 SOL per coin and 5 open positions.
- **Exits — fast.** Stop-loss at -12%, trailing stop (arms at +15%, exits on a
  fall to 82% of peak), partial take-profit (sell half at +100%, let the rest
  run), immediate exit on a creator sell, a whale sell of 4+ SOL, or inflow
  collapse, plus soft/hard time limits.
- **Guardrail probes.** Cheap 0.02 SOL round trips top up the distinct-coin
  count only when pacing says the 20-coin minimum bar is at risk.

The bot is fully deterministic: no clock, no randomness, no network, no
environment access. Two executions produce byte-identical action logs.

## Local result (kit calibration window)

Graded with the competition kit's local grader
(`node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree`):

- Net PnL **+1.199 SOL** on 10 SOL paper capital (hold-cash baseline: 0)
- 100 fills over 41 coins, 44 round trips, max drawdown 4.4%
- Guardrails met (at least 20 coins with a 0.01+ SOL round trip, drawdown
  under 50%); L1 regrade reproduced byte for byte

The final score runs on a future 6-hour window that does not exist yet, so
parameters were chosen from a flat region (nearby settings score within a few
percent) rather than tuned to a spike on the calibration data.

## Layout

- `main.ts` — entrypoint; wires the strategy to the SDK shim
- `strategy.ts` — the whole strategy
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored as the kit instructs
- `.makefun/owner.json` — make.fun account claim file
- `LICENSE` — MIT

## Run

The grader runs `node main.ts` (Node 22.18+ strips the types natively) and
speaks the `agent-fun/replay/v2` protocol over stdin/stdout. There are no
dependencies to install.
