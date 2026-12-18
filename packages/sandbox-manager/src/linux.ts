import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname } from "node:path";
import type { Language, WorkerLimits } from "@hagent/sandbox";
import {runtimeFiles} from "./runtimes.js";
import type { Launcher } from "./index.js";

export interface LinuxOptions {
  memoryBytes?: number;
  tasks?: number;
  cpuPercent?: number;
  /** Bind transient workers to the manager's systemd user unit. */
  parentUnit?: string;
}
const exec = promisify(execFile);
const checked = (n: number) => {
  if (!Number.isSafeInteger(n) || n < 1 || n > 2147483647)
    throw RangeError("Invalid OS limit");
  return n;
};
// No guest data or user-supplied shell fragments. Verify actual delegated
// cgroup controllers before starting the namespace sandbox.
const verifyGroup = [
  'group=/sys/fs/cgroup$(sed -n "s/^0:://p" /proc/self/cgroup)',
  'test "$group" != /sys/fs/cgroup',
  'test "$(cat "$group/memory.max")" -le "$1"',
  'test "$(cat "$group/memory.swap.max")" = 0',
  'test "$(cat "$group/pids.max")" -le "$2"',
  'read quota period < "$group/cpu.max"',
  'test "$quota" != max',
  'test "$((quota * 100))" -le "$(($3 * period))"',
  "shift 3",
  'exec "$@"',
].join("\n");
export function linuxCommand(
  unit: string,
  limits: WorkerLimits,
  timeoutMs: number,
  options: LinuxOptions = {},
  language:Language="javascript",
) {
  if (!/^hagent-worker-[a-f0-9-]+\.service$/.test(unit))
    throw Error("Invalid unit");
  const { parentUnit } = options;
  if (parentUnit && !/^[a-zA-Z0-9_.-]+\.service$/.test(parentUnit))
    throw Error("Invalid manager unit");
  const bytes = checked(options.memoryBytes ?? 256 * 1024 * 1024);
  if (bytes % 4096) throw Error("Expected page-aligned memory limit");
  const tasks = checked(options.tasks ?? 32),
    cpu = checked(options.cpuPercent ?? 100);
  const {worker,modules,index}=runtimeFiles(language);
  return [
    "--user",
    "--quiet",
    "--pipe",
    "--wait",
    "--collect",
    "--expand-environment=no",
    "--unit=" + unit,
    ...(parentUnit
      ? ["-p", "BindsTo=" + parentUnit, "-p", "After=" + parentUnit]
      : []),
    "-p",
    "KillMode=control-group",
    "-p",
    "TimeoutStopSec=2s",
    "-p",
    "RuntimeMaxSec=" + checked(timeoutMs) + "ms",
    "-p",
    "MemoryMax=" + bytes,
    "-p",
    "MemorySwapMax=0",
    "-p",
    "TasksMax=" + tasks,
    "-p",
    "CPUQuota=" + cpu + "%",
    "-p",
    "NoNewPrivileges=yes",
    "-p",
    "LimitCORE=0",
    "--",
    "/bin/sh",
    "-ec",
    verifyGroup,
    "verify",
    String(bytes),
    String(tasks),
    String(cpu),
    "/usr/bin/bwrap",
    "--unshare-all",
    "--unshare-user",
    "--disable-userns",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    "--cap-drop",
    "ALL",
    "--ro-bind",
    "/usr/lib",
    "/usr/lib",
    "--ro-bind",
    "/lib",
    "/lib",
    "--ro-bind-try",
    "/lib64",
    "/lib64",
    "--ro-bind",
    process.execPath,
    "/app/node",
    "--ro-bind",
    worker,
    "/app/worker.mjs",
    ...(index ? ["--ro-bind",dirname(worker)+"/index.js","/app/index.js"] : []),
    "--ro-bind",
    dirname(worker) + "/../package.json",
    "/app/package.json",
    ...modules.flatMap((m) => [
      "--ro-bind",
      m.root,
      "/app/node_modules/" + m.name,
    ]),
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--chdir",
    "/app",
    "--remount-ro",
    "/",
    "--",
    "/app/node",
    "--permission",
    "--conditions=hagent-worker",
    "--allow-fs-read=/app",
    "/app/worker.mjs",
    JSON.stringify(limits),
  ];
}
export function linuxLauncher(options: LinuxOptions = {}): Launcher {
  return ({ limits, timeoutMs, language }) => {
    if (process.platform !== "linux" || process.getuid?.() === 0)
      throw Error("Expected unprivileged Linux user");
    const unit = "hagent-worker-" + crypto.randomUUID() + ".service";
    const env = {
      PATH: "/usr/bin:/bin",
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
    };
    const child = spawn(
      "/usr/bin/systemd-run",
      linuxCommand(unit, limits, timeoutMs, options,language),
      { env, stdio: ["pipe", "pipe", "ignore"] },
    );
    const closed = new Promise<boolean>((resolve) => {
      child.once("error", () => resolve(false));
      child.once("close", (code) => resolve(code === 0));
    });
    return {
      input: child.stdin,
      output: child.stdout,
      closed,
      unit,
      async terminate() {
        // A cancellation can race the transient unit's registration.
        for (let i = 0; i < 3; i++) {
          if (child.exitCode !== null || child.signalCode !== null) return;
          try {
            await exec("/usr/bin/systemctl", ["--user", "stop", unit], {
              env,
              timeout: 4000,
            });
            return;
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
        child.kill("SIGKILL");
      },
    };
  };
}
