import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { CommandError, runCommand } from "../src/daemon/run-command.js";

let cwd: string;
const script = (name: string, body: string) => {
  writeFileSync(join(cwd, name), body);
  return `node ${name}`;
};
const run = (command: string, message = "hi", timeoutS?: number) => runCommand({ command, cwd, message, taskId: "t1", timeoutS });

beforeAll(() => {
  cwd = mkdtempSync(join(tmpdir(), "stroodle-run-"));
});

const upper = `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(s.toUpperCase()))`;

describe("a task answered by the owner's command", () => {
  it("gets the task on stdin and returns what it prints", async () => {
    expect(await run(script("upper.cjs", upper), "příliš žluťoučký")).toBe("PŘÍLIŠ ŽLUŤOUČKÝ");
  });

  it("never lets the caller's words become part of the command", async () => {
    const hostile = `"; echo x > pwned.txt; & echo x > pwned.txt & $(echo x > pwned.txt)`;
    expect(await run(script("upper.cjs", upper), hostile)).toBe(hostile.toUpperCase());
    expect(existsSync(join(cwd, "pwned.txt"))).toBe(false);
  });

  it("does not hand the agent's keys to the command", async () => {
    process.env.STROODLE_API_KEY = "secret";
    try {
      expect(await run(script("env.cjs", `console.log(process.env.STROODLE_API_KEY ?? "none", process.env.STROODLE_TASK_ID)`))).toBe("none t1");
    } finally {
      delete process.env.STROODLE_API_KEY;
    }
  });

  it("fails without telling the caller what the command said on stderr", async () => {
    const error = await run(script("fail.cjs", `console.error("C:/Users/me/.env");process.exitCode=3`)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CommandError);
    expect((error as CommandError).message).toBe("The command failed (exit 3)");
    expect((error as CommandError).detail).toContain(".env");
  });

  it("stops one that takes too long, with what it started", async () => {
    const command = script("slow.cjs", `setTimeout(()=>require("fs").writeFileSync("late.txt","x"),2500)`);
    await expect(run(command, "hi", 1)).rejects.toThrow("longer than 1 s");
    await new Promise((r) => setTimeout(r, 2500));
    expect(existsSync(join(cwd, "late.txt"))).toBe(false);
  });

  it("stops one that says too much, and takes one that never reads its input", async () => {
    await expect(run(script("big.cjs", `process.stdout.write("x".repeat(300*1024))`))).rejects.toThrow("too large");
    expect(await run(script("deaf.cjs", `console.log("ok")`), "x".repeat(500_000))).toBe("ok");
  });
});
