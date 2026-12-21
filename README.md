# Confirmed Momentum, Hard Exits

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/vansouthrace/pump-6h-dec21/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/vansouthrace/pump-6h-dec21/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint (Dec 21)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a) on make.fun: 10 SOL of paper money, at most 5 open positions, ranked by net PnL.

## Strategy

- **Confirmed momentum entries only**: real reserve at least 3 SOL, at least 10 trades from at least 4 distinct buyers, price up 10-160% over roughly the last 24 slots, buys at least 62% of recent volume, and no single large sell in the window.
- **Small, scaled sizing**: 0.05-0.22 SOL per coin scaled by momentum strength, capped by the per-order reserve cap and by a fifth of free cash.
- **Hard exits**: -16% stop, +42% take profit, a trailing stop once up 24%, time exits so capital keeps rotating, early exit when sell volume takes over, and selling into strength near graduation.
- **No rebuys**: a coin traded once is never bought again, which keeps the distinct-coin count climbing toward the 20-coin guardrail.
- **Pace-aware loosening**: if distinct coins bought falls behind the pace needed for 20 round trips, entry bars loosen in steps; risk limits never do.

Deterministic by construction: no clock, no randomness, no environment reads — only the hello/batch data the harness sends. The vendored `vendor/makefun-bot.ts` is the kit SDK shim.

## Guardrails it is built around

At least 20 distinct coins with a round trip of 0.01 SOL or more, and max drawdown of 50% or less. Rotation (time exits, no rebuys, pace-aware loosening) exists for the first; small stakes, five positions maximum and most of the 10 SOL held in reserve exist for the second. A rejected or failed buy releases the coin for a later retry instead of burning its one shot.

## Run

The grader runs `node main.ts` (Node 22.18+) and speaks the replay protocol on stdin/stdout. Diagnostics, if any, go to stderr; stdout carries replies only.
