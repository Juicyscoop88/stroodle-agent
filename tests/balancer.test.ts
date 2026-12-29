import { describe, expect, it } from "vitest";
// @ts-expect-error a plain script, as people run it
import { balance, read } from "../examples/balancer/balancer.mjs";

describe("Balancer (examples/balancer)", () => {
  it("finds the unit that is too strong and a number that makes it fair", () => {
    const units = "Knight: hp 200, damage 12\nArcher: hp 100, damage 12\nMage: hp 100, damage 12";
    const said: string = balance(units);
    expect(said).toMatch(/\*\*Knight\*\* wins 100 %: too strong, loses to nobody/);
    const [, stat, value] = /Change first:\*\* Knight, (damage|hp) \S+ to (\d+(?:\.\d+)?)/.exec(said)!;
    const again: string = balance(units.replace("hp 200, damage 12", stat === "hp" ? `hp ${value}, damage 12` : `hp 200, damage ${value}`));
    const [, rate] = /\*\*Knight\*\* wins (\d+) %/.exec(again)!;
    expect(Math.abs(+rate - 50)).toBeLessThanOrEqual(10);
    // The same question, the same answer.
    expect(balance(units)).toBe(said);
  });

  it("leaves equal ones alone", () => {
    expect(balance("A: hp 100, damage 10\nB: hp 100, damage 10")).toContain("Nothing stands out");
  });

  it("reads what people write, and never leaves a number out in silence", () => {
    expect(read("please balance\n- Orc: 100 hp, 8-12 attack, crit 25%").units).toMatchObject([{ name: "Orc", hp: 100, damage: [8, 12], crit: 25 }]);
    const said: string = balance("A: hp 100, damage 10, luck 5\nB: hp 9");
    expect(said).toContain(`I don't know "luck 5"`);
    expect(said).toContain("B: it needs hp and damage");
    expect(balance("hi")).toContain("Send me units");
  });
});
