import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { dotEnvSecrets, envSecrets, scanResult, scanText, WITHHELD_MESSAGE } from "../src/daemon/secret-scan.js";

const root = mkdtempSync(join(tmpdir(), "stroodle-scan-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const rules = (text: string) => scanText(text, "result text").map((f) => f.rule);

// Built from parts so that no scanner flags this file itself.
const SAMPLES: Record<string, string> = {
  "aws-access-key-id": "AKIA" + "IOSFODNN7EXAMPLE",
  "anthropic-api-key": "sk-ant-" + "api03-abcdefghijklmnopqrstuvwxyz012345",
  "openai-api-key": "sk-" + "proj-abcdefghijklmnopqrstuvwxyz012345",
  "github-token": "ghp_" + "a".repeat(36),
  "github-fine-grained-pat": "github_pat_" + "11ABCDEFG0123456789_abcdefghijklmnop",
  "slack-token": "xoxb-" + "123456789012-abcdefghij",
  "stripe-live-key": "sk_live_" + "abcdefghijklmnop1234",
  "private-key-pem": "-----BEGIN " + "RSA PRIVATE KEY-----\nMIIE...",
  jwt: "eyJhbGciOiJIUzI1NiJ9" + ".eyJzdWIiOiIxMjM0NTY3ODkwIn0" + ".dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
};

describe("secret formats", () => {
  for (const [rule, sample] of Object.entries(SAMPLES)) {
    it(`flags ${rule}`, () => {
      expect(rules(`here you go: ${sample} done`)).toContain(rule);
    });
  }

  it("does not mistake an Anthropic key for an OpenAI key", () => {
    expect(rules(SAMPLES["anthropic-api-key"])).not.toContain("openai-api-key");
  });

  it("lets clean text pass", () => {
    const clean = "The report is ready. Revenue grew 12% in Q3; see summary.md (2 KB). Key findings: the API is stable, " +
      "tokens are rotated monthly, and the secret to growth is distribution. sk-learn is a library.";
    expect(scanText(clean, "result text")).toEqual([]);
  });
});

describe("known values", () => {
  it("flags values of secret-looking environment variables, at least 12 characters", () => {
    const known = envSecrets({ MY_SERVICE_TOKEN: "zz-very-private-123", SHORT_KEY: "abc", PATH: "/usr/bin:/bin:/usr/local/bin" });
    expect(known.map((k) => k.label)).toEqual(["env MY_SERVICE_TOKEN"]);
    const findings = scanText("the token is zz-very-private-123", "result text", known);
    expect(findings).toEqual([{ rule: "known-secret (env MY_SERVICE_TOKEN)", where: "result text" }]);
    expect(scanText("nothing here /usr/bin:/bin", "result text", known)).toEqual([]);
  });

  it("flags values of the project's .env files", () => {
    const project = join(root, "p1");
    mkdirSync(project);
    writeFileSync(join(project, ".env"), "# comment\nDATABASE_URL=postgres://u:hunter2hunter2@db/x\nexport QUOTED=\"quoted-value-1234\"\nSHORT=abc\n");
    writeFileSync(join(project, ".env.local"), "LOCAL_THING=local-value-123456 # note\n");
    writeFileSync(join(project, "notenv"), "OTHER=other-value-123456\n");
    const known = dotEnvSecrets(project);
    expect(known.map((k) => k.label).sort()).toEqual([".env DATABASE_URL", ".env QUOTED", ".env.local LOCAL_THING"]);
    expect(scanText("conn postgres://u:hunter2hunter2@db/x", "result text", known)).toHaveLength(1);
    expect(scanText("quoted-value-1234", "result text", known)).toHaveLength(1);
    expect(scanText("local-value-123456", "result text", known)).toHaveLength(1);
    expect(scanText("other-value-123456", "result text", known)).toEqual([]);
  });

  it("scans files in the job folder and never puts the secret in a finding or the message", () => {
    const job = join(root, "job");
    mkdirSync(join(job, "out"), { recursive: true });
    writeFileSync(join(job, "out", "leak.txt"), `key ${SAMPLES["github-token"]}`);
    writeFileSync(join(job, "ok.md"), "fine");
    const known = [{ label: "env X_SECRET", value: "canary-value-0001" }];
    const findings = scanResult("text with canary-value-0001", job, known);
    expect(findings).toEqual([
      { rule: "known-secret (env X_SECRET)", where: "result text" },
      { rule: "github-token", where: "file out/leak.txt" },
    ]);
    const all = JSON.stringify(findings) + WITHHELD_MESSAGE;
    expect(all).not.toContain("canary-value-0001");
    expect(all).not.toContain(SAMPLES["github-token"]);
  });
});
