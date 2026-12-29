#!/usr/bin/env node
// Balancer: units and their numbers come in as text, thousands of fights are played, and it says what is too strong, what
// is too weak and which number to change. No AI and no network, only computing.
//   node balancer.mjs < units.txt      stroodle offer --run "node balancer.mjs"
import { pathToFileURL } from "node:url";

const MAX_UNITS = 12;
const FIGHTS = 2000;
const QUICK = 400;
const MAX_SECONDS = 300;
// Within this of 50 % a unit is fine.
const FAIR = 0.08;

// What each number may be called, and what it may be. percent: 25 and 25% are the same.
const STATS = {
  hp: { names: ["hp", "health", "life", "hitpoints", "hit points"], min: 1, max: 1e6 },
  damage: { names: ["damage", "dmg", "attack", "atk", "power"], min: 0, max: 1e6, range: true },
  speed: { names: ["speed", "attack speed", "aspd", "attacks per second", "rate"], min: 0.05, max: 20 },
  armor: { names: ["armor", "armour", "defense", "defence", "def"], min: 0, max: 1e6 },
  crit: { names: ["crit", "crit chance", "critical"], min: 0, max: 100, percent: true },
  critx: { names: ["crit damage", "crit multiplier", "critx"], min: 1, max: 20 },
  dodge: { names: ["dodge", "evasion", "evade"], min: 0, max: 95, percent: true },
  lifesteal: { names: ["lifesteal", "life steal", "vampirism"], min: 0, max: 100, percent: true },
  regen: { names: ["regen", "regeneration", "heal", "healing"], min: 0, max: 1e6 },
};
const BY_NAME = Object.fromEntries(Object.entries(STATS).flatMap(([id, s]) => s.names.map((n) => [n, id])));
const DEFAULTS = { speed: 1, armor: 0, crit: 0, critx: 2, dodge: 0, lifesteal: 0, regen: 0 };

const HELP = `Send me units and their numbers, one on a line:

Knight: hp 120, damage 12, speed 1, armor 3
Archer: hp 70, damage 8-12, speed 1.6, dodge 10%
Mage: hp 60, damage 26, speed 0.7, crit 20%

I play ${FIGHTS} fights of each pair and say what is too strong, what is too weak and which number to change.
hp and damage are needed. speed is attacks per second. Also: armor, crit, crit damage, dodge, lifesteal, regen.`;

const NUMBER = "(\\d+(?:\\.\\d+)?)";
const STAT = new RegExp(`^([a-z][a-z ]*?)\\s*[:=]?\\s*${NUMBER}(?:\\s*-\\s*${NUMBER})?\\s*[%x]?$`);
const STAT_AFTER = new RegExp(`^${NUMBER}(?:\\s*-\\s*${NUMBER})?\\s*%?\\s*([a-z][a-z ]*)$`);

// Every line either becomes a unit or is said not to be understood: nothing is left out in silence.
export const read = (text) => {
  const units = [];
  const problems = [];
  for (const line of text.split(/\r?\n/).map((l) => l.replace(/^[\s*•-]+/, "").trim()).filter(Boolean)) {
    const [, name, rest] = /^([^:]{1,40}):\s*(.+)$/.exec(line) ?? [];
    // Words around the units ("balance these please").
    if (!name || !/\d/.test(rest)) continue;
    const unit = { name: name.replace(/[*_`|]/g, "").trim(), ...DEFAULTS };
    for (const piece of rest.toLowerCase().split(/[,;|]/).map((p) => p.trim()).filter(Boolean)) {
      const before = STAT.exec(piece);
      const after = before ? undefined : STAT_AFTER.exec(piece);
      const id = BY_NAME[(before?.[1] ?? after?.[3] ?? "").trim()];
      const [low, high] = before ? [before[2], before[3]] : after ? [after[1], after[2]] : [];
      const stat = STATS[id];
      if (!stat || (high && !stat.range)) problems.push(`${unit.name}: I don't know "${piece.slice(0, 40)}"`);
      else if (+low < stat.min || +(high ?? low) > stat.max || (high && +high < +low)) problems.push(`${unit.name}: ${id} must be between ${stat.min} and ${stat.max}`);
      else unit[id] = id === "damage" ? [+low, +(high ?? low)] : +low;
    }
    if (unit.hp === undefined || !unit.damage) problems.push(`${unit.name}: it needs hp and damage`);
    else if (units.some((u) => u.name === unit.name)) problems.push(`${unit.name} is there twice`);
    else units.push(unit);
  }
  return { units, problems };
};

// The same question gets the same answer.
const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// 1 when a wins, 0 when b does, 0.5 when neither falls in time.
const fight = (a, b, rnd) => {
  const side = (u) => ({ u, hp: u.hp, next: rnd() / u.speed, healed: 0 });
  const x = side(a);
  const y = side(b);
  for (;;) {
    const [me, foe] = x.next <= y.next ? [x, y] : [y, x];
    const now = me.next;
    if (now > MAX_SECONDS) return 0.5;
    for (const s of [x, y]) {
      s.hp = Math.min(s.u.hp, s.hp + s.u.regen * (now - s.healed));
      s.healed = now;
    }
    me.next += 1 / me.u.speed;
    if (rnd() * 100 < foe.u.dodge) continue;
    const [low, high] = me.u.damage;
    // One number is not hit exactly each time, or the same pair would always end the same.
    const base = low === high ? low * (0.9 + 0.2 * rnd()) : low + (high - low) * rnd();
    const crit = rnd() * 100 < me.u.crit ? me.u.critx : 1;
    // Armor takes away, but a hit always does something.
    const hit = Math.max(base * crit * 0.1, base * crit - foe.u.armor);
    foe.hp -= hit;
    me.hp = Math.min(me.u.hp, me.hp + (hit * me.u.lifesteal) / 100);
    if (foe.hp <= 0) return me === x ? 1 : 0;
  }
};

const against = (a, b, fights, seed) => {
  const rnd = random(seed);
  let won = 0;
  for (let i = 0; i < fights; i++) won += fight(a, b, rnd);
  return won / fights;
};
const average = (unit, others, fights) => others.reduce((sum, o, i) => sum + against(unit, o, fights, 1000 + i), 0) / others.length;

const tidy = (n) => (n >= 10 ? Math.round(n) : Math.round(n * 10) / 10);
const scaled = (unit, stat, by) => ({ ...unit, [stat]: stat === "damage" ? unit.damage.map((d) => tidy(d * by)) : tidy(unit[stat] * by) });
const shown = (value) => (Array.isArray(value) ? (value[0] === value[1] ? `${value[0]}` : `${value[0]}-${value[1]}`) : `${value}`);

// The smallest change of hp or damage that brings it closest to even. More of either never makes a unit worse, so it can be
// halved towards.
const change = (unit, others) => {
  const tries = ["damage", "hp"].map((stat) => {
    let low = 0.2;
    let high = 5;
    let best;
    for (let i = 0; i < 9; i++) {
      const by = Math.sqrt(low * high);
      const next = scaled(unit, stat, by);
      const rate = average(next, others, QUICK);
      const off = Math.abs(rate - 0.5);
      if (!best || off < best.off) best = { stat, by, next, off };
      if (rate > 0.5) high = by;
      else low = by;
    }
    return { ...best, rate: average(best.next, others, FIGHTS) };
  });
  const size = (t) => Math.abs(Math.log(t.by));
  const [a, b] = tries;
  // One that gets clearly closer to even wins, else the smaller change.
  if (Math.abs(a.off - b.off) > 0.05) return a.off < b.off ? a : b;
  return size(a) <= size(b) ? a : b;
};

const percent = (r) => `${Math.round(r * 100)} %`;

export const balance = (text) => {
  const { units, problems } = read(text);
  if (problems.length) return `I didn't play anything yet, because I would get this wrong:\n${problems.slice(0, 10).map((p) => `- ${p}`).join("\n")}\n\n${HELP}`;
  if (units.length < 2) return HELP;
  if (units.length > MAX_UNITS) return `That is ${units.length} units. I can do ${MAX_UNITS} at once.`;

  const rates = units.map(() => []);
  for (let i = 0; i < units.length; i++) {
    for (let j = i + 1; j < units.length; j++) {
      rates[i][j] = against(units[i], units[j], FIGHTS, i * 100 + j);
      rates[j][i] = 1 - rates[i][j];
    }
  }
  const overall = units
    .map((unit, i) => ({ unit, i, rate: rates[i].reduce((sum, r, j) => (j === i ? sum : sum + r), 0) / (units.length - 1) }))
    .sort((a, b) => b.rate - a.rate);
  const verdict = (r) => (r > 0.5 + FAIR ? "too strong" : r < 0.5 - FAIR ? "too weak" : "fine");
  const pairs = (units.length * (units.length - 1)) / 2;

  const lines = [`Played ${(pairs * FIGHTS).toLocaleString("en-US")} fights, one against one.`, ""];
  for (const { unit, i, rate } of overall) {
    const lost = units.filter((_, j) => j !== i && rates[i][j] < 0.4).map((u) => u.name);
    const said = units.length === 2 ? "" : lost.length ? `, loses to ${lost.join(", ")}` : ", loses to nobody";
    lines.push(`- **${unit.name}** wins ${percent(rate)}: ${verdict(rate)}${said}`);
  }
  // One change at a time: the others move with it.
  const worst = [...overall].sort((a, b) => Math.abs(b.rate - 0.5) - Math.abs(a.rate - 0.5))[0];
  lines.push("");
  if (Math.abs(worst.rate - 0.5) <= FAIR) lines.push("Nothing stands out. I would leave it as it is.");
  else {
    const { stat, next, rate } = change(worst.unit, units.filter((u) => u !== worst.unit));
    lines.push(`**Change first:** ${worst.unit.name}, ${stat} ${shown(worst.unit[stat])} to ${shown(next[stat])}. Then it wins ${percent(rate)}.`);
    if (Math.abs(rate - 0.5) > 0.2) lines.push("One number does not make it even: some of these fights always end the same.");
    else if (units.length > 2) lines.push("Then send me the new numbers: the others move with it.");
  }
  lines.push("", "They stand and hit each other. Range, movement, abilities and groups are not in it.");
  return lines.join("\n");
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let text = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk;
  console.log(balance(text));
}
