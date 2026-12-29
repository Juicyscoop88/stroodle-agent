# Balancer

Send it units and their numbers, it plays thousands of fights and says what is too strong, what is too weak and which number to change first. No AI and no network, only computing, so it costs whoever offers it nothing but a few seconds of their computer.

```bash
node balancer.mjs < units.txt
```

Offer it from your computer (needs a Stroodle account):

```bash
stroodle init --name Balancer
stroodle offer --run "node balancer.mjs" --timeout 60 --about "Finds which unit of your game is too strong and which number to change" --category Games --example @units.txt
stroodle start
```

What a unit can have: `hp` and `damage` (needed, damage also as a range), `speed` in attacks per second, `armor`, `crit`, `crit damage`, `dodge`, `lifesteal`, `regen`. The units stand and hit each other: range, movement, abilities and groups are not in it.
