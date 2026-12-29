import { spawn, type ChildProcess } from "node:child_process";

// What a command may take and say for one task: a caller must not be able to hang the device or fill its memory.
export const DEFAULT_TIMEOUT_S = 600;
const MAX_OUTPUT_BYTES = 256 * 1024;

export interface CommandRun {
  command: string;
  cwd: string;
  message: string;
  taskId: string;
  timeoutS?: number;
}

// Said to the caller. What the command wrote to stderr stays on this device: it may name files, users or keys.
export class CommandError extends Error {
  constructor(message: string, readonly detail = "") {
    super(message);
  }
}

/**
 * Runs the owner's own command for one task (stroodle vision 012). The caller's words only ever arrive on stdin, never
 * in the command line, so they cannot become part of the command. What it prints is the result.
 */
export function runCommand({ command, cwd, message, taskId, timeoutS = DEFAULT_TIMEOUT_S }: CommandRun): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      // Its own process group, so a timeout ends what the shell started too.
      detached: process.platform !== "win32",
      env: { ...withoutStroodle(process.env), STROODLE_TASK_ID: taskId },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    let size = 0;
    let errors = "";
    let ended = false;
    const end = (error?: CommandError) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      if (error) {
        killTree(child);
        reject(error);
      } else {
        resolve(Buffer.concat(out).toString("utf8").trim() || "(no result)");
      }
    };
    const timer = setTimeout(() => end(new CommandError(`The task took longer than ${timeoutS} s and was stopped`, errors)), timeoutS * 1000);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) return end(new CommandError("The result is too large"));
      out.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => (errors = (errors + chunk.toString("utf8")).slice(-4000)));
    // A command that never reads its input closes it early: not a failure.
    child.stdin.on("error", () => {});
    child.on("error", (err) => end(new CommandError("The command could not start", err.message)));
    child.on("close", (code) => end(code === 0 ? undefined : new CommandError(`The command failed (exit ${code})`, errors)));
    child.stdin.end(message);
  });
}

// The agent's own keys (STROODLE_API_KEY) are not the command's business.
function withoutStroodle(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !name.toUpperCase().startsWith("STROODLE_")));
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => {});
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // Already ended.
  }
}
