import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { listJobFiles, looksSecret } from "./selling.js";

// Output secrets scan (stroodle spec 059): before a sold task's result leaves the runtime, look for anything that
// looks like a key or token, and for the seller's own secret values. A finding names the rule and where it matched,
// never the value.

export interface SecretRule {
  id: string;
  re: RegExp;
}

export const SECRET_RULES: SecretRule[] = [
  { id: "aws-access-key-id", re: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/ },
  { id: "anthropic-api-key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { id: "openai-api-key", re: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/ },
  { id: "github-token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b/ },
  { id: "github-fine-grained-pat", re: /\bgithub_pat_[A-Za-z0-9_]{22,}/ },
  { id: "slack-token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { id: "stripe-live-key", re: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}/ },
  { id: "private-key-pem", re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { id: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
];

export const MIN_SECRET_VALUE = 12;

export interface KnownSecret {
  /** Where the value came from, e.g. "env GITHUB_TOKEN" or ".env DATABASE_URL". Never the value. */
  label: string;
  value: string;
}

export interface SecretFinding {
  rule: string;
  where: string;
}

/** Values of the seller's environment whose variable name looks secret, at least 12 characters long. */
export function envSecrets(env: NodeJS.ProcessEnv): KnownSecret[] {
  return Object.entries(env)
    .filter(([k, v]) => looksSecret(k) && typeof v === "string" && v.length >= MIN_SECRET_VALUE)
    .map(([k, v]) => ({ label: `env ${k}`, value: v as string }));
}

/** Values of KEY=VALUE lines in the project's .env* files, at least 12 characters long. */
export function dotEnvSecrets(projectDir: string): KnownSecret[] {
  let names: string[];
  try {
    names = readdirSync(projectDir).filter((n) => n.startsWith(".env"));
  } catch {
    return [];
  }
  const out: KnownSecret[] = [];
  for (const name of names) {
    let text: string;
    try {
      if (!statSync(join(projectDir, name)).isFile()) continue;
      text = readFileSync(join(projectDir, name), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (!m) continue;
      let value = m[2];
      if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
      else value = value.replace(/\s+#.*$/, "");
      if (value.length >= MIN_SECRET_VALUE) out.push({ label: `${name} ${m[1]}`, value });
    }
  }
  return out;
}

/** What in one text looks like a secret. Pure: the text and the known values in, rule names out. */
export function scanText(text: string, where: string, known: KnownSecret[] = []): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const rule of SECRET_RULES) if (rule.re.test(text)) findings.push({ rule: rule.id, where });
  for (const k of known) if (k.value && text.includes(k.value)) findings.push({ rule: `known-secret (${k.label})`, where });
  return findings;
}

/** Scan the result text and every regular file in the job folder (links are not followed). */
export function scanResult(text: string, jobDir: string | null, known: KnownSecret[]): SecretFinding[] {
  const findings = scanText(text, "result text", known);
  if (jobDir) {
    for (const f of listJobFiles(jobDir)) {
      if (f.link) continue;
      let content: string;
      try {
        content = readFileSync(join(jobDir, f.path), "utf8");
      } catch {
        findings.push({ rule: "unreadable-file", where: `file ${f.path}` });
        continue;
      }
      findings.push(...scanText(content, `file ${f.path}`, known));
    }
  }
  return findings;
}

export const WITHHELD_MESSAGE =
  "The result was withheld because it looked like it contained a secret (a key, token or password). Nothing was returned.";
