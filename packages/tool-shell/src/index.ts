import { spawn } from "node:child_process";
import type { Tool } from "@hargeness/core";

export interface ShellOptions {
  cwd?: string;
  executable?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface ShellResult {
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

function capture(limit: number) {
  const buffers: Buffer[] = [];
  let bytes = 0;
  return {
    append(chunk: Buffer) {
      if (bytes < limit) buffers.push(chunk.subarray(0, limit - bytes));
      bytes += chunk.length;
    },
    read() {
      return Buffer.concat(buffers).toString("utf8");
    },
    truncated() {
      return bytes > limit;
    },
  };
}

/** Unrestricted POSIX host execution. Only install in a trusted host. */
export function shell(
  options: ShellOptions = {},
): Tool<{ command: string }, ShellResult> {
  const {
    cwd = process.cwd(),
    executable = "/bin/sh",
    env = process.env,
    timeoutMs = 120000,
    maxBytes = 65536,
  } = options;
  if (process.platform === "win32")
    throw new Error("Host shell requires POSIX");
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 0 ||
    timeoutMs > 2147483647 ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 0
  )
    throw new Error("Invalid shell limits");
  return {
    name: "shell",
    description:
      "Execute a command on the host in a fresh POSIX shell. Returns exit code, signal, stdout and stderr as JSON. No interactive stdin.",
    parameters: {
      type: "object",
      properties: { command: { type: "string", minLength: 1 } },
      required: ["command"],
      additionalProperties: false,
    },
    execute({ command }, { signal }) {
      signal.throwIfAborted();
      if (typeof command !== "string" || !command.trim())
        throw new Error("Missing command");
      return new Promise<ShellResult>((resolve, reject) => {
        const child = spawn(executable, ["-c", command], {
          cwd,
          env,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const stdout = capture(maxBytes),
          stderr = capture(maxBytes);
        child.stdout.on("data", stdout.append);
        child.stderr.on("data", stderr.append);
        let timedOut = false;
        // The shell can exit while descendants still hold the pipes.
        function stop() {
          try {
            if (child.pid) process.kill(-child.pid, "SIGKILL");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH")
              reject(error);
          }
          child.stdout.destroy();
          child.stderr.destroy();
        }
        const timer = timeoutMs
          ? setTimeout(() => {
              timedOut = true;
              stop();
            }, timeoutMs)
          : undefined;
        signal.addEventListener("abort", stop, { once: true });
        child.once("error", reject);
        child.once("close", (code, exitSignal) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", stop);
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          resolve({
            code,
            signal: exitSignal,
            timedOut,
            stdout: stdout.read(),
            stderr: stderr.read(),
            truncated: stdout.truncated() || stderr.truncated(),
          });
        });
      });
    },
  };
}
