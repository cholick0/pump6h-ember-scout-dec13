# Ember Scout — pump.fun 6h paper sprint bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/cholick0/pump6h-ember-scout-dec13/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/cholick0/pump6h-ember-scout-dec13/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A deterministic paper-trading bot built for the
[make.fun](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
"Pump.fun Paper Sprint: Sharpest 6h Trader Wins" bounty. It trades 10 SOL of
paper money on a replay of pump.fun bonding-curve events (agent-fun/replay/v2),
ranked on net PnL after fees. Nothing is traded for real.

## Strategy in one paragraph

Ember Scout buys the dip of a proven runner: a coin that already multiplied
at least 2.6x off its create price, pulled back 15-38% from its peak, still
sits at least 1.6x above create, holds 6-90 SOL of real reserves, and is
still drawing fresh net buy inflow from at least four distinct wallets with
no single wallet dominating the bid and the creator not selling. Entries
start small (0.12 SOL, always inside the harness 1%-of-reserve order cap)
and pyramid in 0.18 SOL steps only while price and inflow keep confirming,
up to a per-coin stake cap. Exits bank 40% at +22%, then protect the rest
with breakeven and trailing stops; a -15% stop-loss, a creator-sell exit,
and dead/stale/time exits free slots quickly. Paced 0.02 SOL probe round
trips on liquid curves bank the 20-coin guardrail early. See
[STRATEGY.md](STRATEGY.md) for the full rule set.

## Run

Node 22.18 or later, no dependencies (the make.fun SDK shim is vendored in
`vendor/makefun-bot.ts`, byte-identical to the kit SDK):

```
node main.ts
```

The bot speaks the agent-fun/replay/v2 protocol on stdin/stdout: it reads
`hello`/`batch`/`done` messages and replies with orders. It is fully
deterministic — no clock, no randomness, no file I/O — so two executions on
the same event stream produce byte-identical action logs.

## Layout

- `main.ts` — the strategy (entrypoint at repo root)
- `vendor/makefun-bot.ts` — vendored make.fun replay SDK
- `STRATEGY.md` — rule-by-rule description and risk limits
- `prompt.txt` — the build prompt for this entry
- `LICENSE` — MIT
