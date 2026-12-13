# Ember Scout — strategy notes

Bounty: make.fun `u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe`
(Pump.fun Paper Sprint: Sharpest 6h Trader Wins). Paper only: 10 SOL
bankroll, max 5 open positions, buys capped at 100 bps of a curve's real
SOL reserve per reply, 2-slot latency, ~125 bps curve fees plus priority
fee per transaction, 2% failed transactions. Ranked on net PnL after fees;
a paid place needs net PnL above holding cash, at least 20 coins with a
>= 0.01 SOL round trip, and max drawdown <= 50%. The final window is a
fresh 6 hours of chain data recorded after entries close, so every rule
below is written to generalize, not to fit the dev window.

## Entry — buy the dip of a proven runner

A coin becomes a candidate only when all of these hold on the current batch:

- Age 30-6000 slots since creation (or first sighting).
- Real reserves 6-90 SOL: liquid enough that the 1% order cap allows a
  meaningful stake, not so late that the curve is crowded near completion.
- Peak price at least 2.6x the create price (demand is proven, not hoped).
- Current price 15-38% below that peak (a dip, not a top-tick chase and
  not a collapse), and still at least 1.6x the create price.
- Net buy inflow >= 0.6 SOL over the last 8 slots and gross buy volume
  >= 1.2 SOL over the last 25 slots, with sell volume at most 55% of buy
  volume — the dip is being bought, not distributed into.
- At least 4 distinct buyers in the last 30 slots and the largest buyer at
  most 65% of buy volume — no single-wallet bid.
- The creator has not sold. Creator sells blacklist a coin permanently.
- At most 2 entries per coin, with a 90-slot cooldown after a normal exit;
  stop-loss and creator-sell exits blacklist the coin for good.

Candidates are ranked by inflow relative to reserves (plus a breadth bonus
and a dip-quality term), ties broken by mint address, and at most 4 main
positions run at once so a slot stays free for guardrail probes.

## Sizing — small first, pyramid on confirmation

- Initial stake 0.12 SOL, never above the harness order cap, skipped if the
  cap allows less than 0.04 SOL.
- Pyramid adds of 0.18 SOL after each further +4% price leg while 8-slot
  inflow stays positive, up to 0.9 SOL per coin (1.6 SOL when entry inflow
  or reserves were exceptional).
- Total main exposure capped at 5.5 SOL of the 10 SOL bankroll; buys keep
  a 0.5 SOL cash buffer. Buy slippage tolerance 2000 bps; sells uncapped so
  exits always land.

## Exits — bank early, cut fast, let runners run

- Bank 35% of the position at +18% estimated value over cost.
- After banking: exit the rest at breakeven, or on a 25% trailing stop once
  the peak gain reached +60%.
- Blow-off trail: after a +250% peak, exit on a 35% pullback from peak.
- Hard stop-loss at -12% (blacklist). Immediate exit if the creator sells
  while holding (blacklist).
- Dead exit: held 120+ slots, underwater > 3%, no inflow. Stale exit:
  held 200+ slots without reaching +6%. Time exit: held 1500+ slots
  without reaching +40%.

## Guardrail probes

Until 24 round trips are banked (minimum is 20), a 0.02 SOL probe is paced
every 700 slots into the most liquid touched curve (reserves >= 10 SOL, not
into a dump) whenever a position slot is free, and sold after 20 slots or
an +/-8% move. A probe up 30%+ is promoted to a main position instead of
being sold. Probe cost is bounded by fees (~0.0007 SOL each) and buys
certainty on the distinct-coin guardrail in any window shape.

## Determinism and speed

No clock, no randomness, no file I/O, no folder creation or deletion.
Only mints touched by the current batch are scored for entry; tick history
is pruned to the last 40 slots. Two executions on the same stream produce
byte-identical orders, and a full dev-window run takes seconds against the
1800 s wall budget.
