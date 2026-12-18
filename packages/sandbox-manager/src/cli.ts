#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
  readlinkSync,
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { createConnection } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { encode, frames, defaults } from "@hagent/sandbox/protocol";
import { serveSandbox, linuxLauncher } from "./index.js";

const unit = "hagent-sandbox.service";
function ctl(...args: string[]) {
  return execFileSync("/usr/bin/systemctl", ["--user", ...args], {
    encoding: "utf8",
    timeout: 15000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
function runtimeDir() {
  const dir = process.env.XDG_RUNTIME_DIR;
  if (!dir || !isAbsolute(dir) || lstatSync(dir).uid !== process.getuid?.())
    throw Error("A user systemd session with XDG_RUNTIME_DIR is required");
  return dir;
}
function check() {
  if (process.platform !== "linux" || process.getuid?.() === 0)
    throw Error("Run as a non-root Linux user");
  for (const file of ["bwrap", "systemd-run", "systemctl"])
    try {
      accessSync("/usr/bin/" + file, constants.X_OK);
    } catch {
      throw Error("Missing /usr/bin/" + file);
    }
  if (!existsSync("/sys/fs/cgroup/cgroup.controllers"))
    throw Error("cgroup v2 is required");
  runtimeDir();
  ctl("show", "--property=Version");
  const help = execFileSync("/usr/bin/systemd-run", ["--help"], {
    encoding: "utf8",
  });
  if (!help.includes("--expand-environment"))
    throw Error("systemd-run 254 or later is required");
}
async function probe(socket: string) {
  const s = createConnection(socket);
  s.on("error", () => {});
  const t = setTimeout(() => s.destroy(), 12000);
  try {
    s.write(encode({ code: "6*7" }, defaults.frameBytes));
    for await (const frame of frames(s, defaults.frameBytes)) {
      if (frame.ok === true && frame.result === "42") return;
      break;
    }
    throw Error("Sandbox service check failed");
  } finally {
    clearTimeout(t);
    s.destroy();
  }
}
async function waitReady(socket: string) {
  for (let i = 0; i < 50 && !existsSync(socket); i++) await sleep(100);
  await probe(socket);
}
function quote(path: string) {
  if (!isAbsolute(path) || /[\r\n\0]/.test(path))
    throw Error("Invalid executable path");
  return JSON.stringify(path)
    .replaceAll("%", "%%")
    .replaceAll("$", () => "$$");
}
export function serviceDefinition(node: string, cli: string) {
  return [
    "# Managed by hagent-sandbox setup",
    "[Unit]",
    "Description=Hagent sandbox manager",
    "[Service]",
    "Type=exec",
    "RuntimeDirectory=hagent-sandbox",
    "RuntimeDirectoryMode=0700",
    "UMask=0077",
    "NoNewPrivileges=yes",
    "Restart=on-failure",
    "KillMode=control-group",
    "ExecStart=" + quote(node) + " " + quote(cli) + " serve",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}
export async function verifyLinux() {
  check();
  const launch = linuxLauncher();
  const child = launch({ limits: defaults, timeoutMs: 10000, program: false });
  child.input.on("error", () => {});
  child.input.end(encode({ code: "6*7" }, defaults.frameBytes));
  const reply = await frames(child.output, defaults.frameBytes).next();
  if (!(await child.closed) || reply.done || reply.value.result !== "42")
    throw Error(
      "Isolated Worker failed. Check systemd user delegation, Bubblewrap, user namespaces and cgroup v2.",
    );
  // Force an abnormal exit while a Program is waiting for a host reply.
  const interrupted = launch({
    limits: defaults,
    timeoutMs: 15000,
    program: true,
  });
  interrupted.input.on("error", () => {});
  try {
    interrupted.input.write(
      encode(
        { program: true, code: 'await state.get("probe");return 1' },
        defaults.frameBytes,
      ),
    );
    const call = await frames(interrupted.output, defaults.frameBytes).next();
    if (call.done || call.value.method !== "state.get")
      throw Error("RPC self-test failed");
    const group = ctl(
      "show",
      "--property=ControlGroup",
      "--value",
      interrupted.unit!,
    );
    if (!group.startsWith("/") || !group.endsWith("/" + interrupted.unit!))
      throw Error("Missing worker cgroup");
    const path = join("/sys/fs/cgroup", group);
    const members = readFileSync(join(path, "cgroup.procs"), "utf8")
      .trim()
      .split(/\s+/);
    const worker = members.find((pid) =>
      readFileSync("/proc/" + pid + "/cmdline", "utf8").startsWith(
        "/app/node\0",
      ),
    );
    if (!worker) throw Error("Missing isolated Node worker");
    for (const ns of ["user", "pid", "net", "mnt", "ipc"]) {
      if (
        readlinkSync("/proc/" + worker + "/ns/" + ns) ===
        readlinkSync("/proc/self/ns/" + ns)
      )
        throw Error("Shared namespace: " + ns);
    }
    ctl("kill", "--signal=SIGKILL", interrupted.unit!);
    if (await interrupted.closed) throw Error("Unexpected successful exit");
    for (let i = 0; i < 50 && existsSync(path); i++) await sleep(100);
    if (existsSync(path)) throw Error("Worker cgroup still present");
  } finally {
    await interrupted.terminate();
    interrupted.input.destroy();
  }
}
async function main() {
  const command = process.argv[2];
  if (command === "verify") {
    await verifyLinux();
    console.log("Worker and cgroup recovery verified");
    return;
  }
  if (command !== "setup" && command !== "serve")
    throw Error("Usage: hagent-sandbox setup | serve | verify");
  check();
  const socket = join(runtimeDir(), "hagent-sandbox", "manager.sock");
  if (command === "serve") {
    const service = await serveSandbox(socket, { linux: { parentUnit: unit } });
    const close = () => {
      void service.close().then(() => process.exit(0));
    };
    process.once("SIGTERM", close);
    process.once("SIGINT", close);
    return;
  }
  await verifyLinux();
  const dir = join(
    process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
    "systemd",
    "user",
  );
  const path = join(dir, unit);
  const content = serviceDefinition(
    process.execPath,
    fileURLToPath(import.meta.url),
  );
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const created = !existsSync(path);
  if (created) writeFileSync(path, content, { flag: "wx", mode: 0o600 });
  else if (!lstatSync(path).isFile() || readFileSync(path, "utf8") !== content)
    throw Error("Refusing to replace a different service: " + path);
  try {
    ctl("daemon-reload");
    ctl("enable", "--now", unit);
    await waitReady(socket);
  } catch (error) {
    if (created) {
      ctl("disable", "--now", unit);
      if (readFileSync(path, "utf8") === content) unlinkSync(path);
      ctl("daemon-reload");
    }
    throw error;
  }
  console.log("Hagent sandbox ready: " + socket);
}
if (import.meta.main)
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : "Setup failed");
    process.exitCode = 1;
  });
