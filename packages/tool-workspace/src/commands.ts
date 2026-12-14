import { spawn, execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync, readdirSync } from "node:fs";
import { check, hash, load, remove, pathAllowed, type Files } from "./files.js";
import { dockerRunner, preflight } from "./docker.js";

export type Profile = {
  exe: string;
  args: string[];
  extra?: boolean;
  network?: "none" | "bridge";
  lockfile?: boolean;
};
export type RunnerOptions = {
  image: string;
  commands: Record<string, Profile>;
  persist: string[];
  seconds: number;
};
const docker = "/usr/bin/docker";
const env = { PATH: "/usr/bin:/bin", HOME: "/nonexistent", LANG: "C" };
const control = (...args: string[]) =>
  execFileSync(docker, args, {
    env,
    timeout: 15000,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

// Only an expendable copy and explicitly named output directories cross
// into the container. Never traverse the output trees on the host.
export async function projectRunner(state: string, config: RunnerOptions) {
  const { commands, persist, image, seconds } = config;
  check(Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 7200);
  check(!state.includes(",") && !state.includes('"') && process.getuid!() > 0);
  check(new Set(persist).size === persist.length);
  const mounts: string[] = [];
  for (const dir of persist) {
    check(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(dir));
    const path = join(state, "cache", dir);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    mounts.push("--mount", "type=bind,source=" + path + ",target=/src/" + dir);
  }
  for (const [id, p] of Object.entries(commands)) {
    check(
      /^[a-z][a-z0-9_-]{0,47}$/.test(id) &&
        /^\/[a-zA-Z0-9_./+-]+$/.test(p.exe) &&
        !p.exe.includes(".."),
    );
    check(
      Array.isArray(p.args) &&
        p.args.every((a) => typeof a === "string" && !a.includes("\0")),
    );
    check(
      [undefined, "bridge", "none"].includes(p.network) &&
        [undefined, true, false].includes(p.extra) &&
        [undefined, true, false].includes(p.lockfile),
    );
  }
  const name = "studio-" + hash(state).slice(0, 32);
  const clean = () => {
    const id = control(
      "ps",
      "-aq",
      "--no-trunc",
      "--filter",
      "name=^/" + name + "$",
      "--filter",
      "label=studio=" + hash(state),
    );
    if (id) check(/^[0-9a-f]{64}$/.test(id) && control("rm", "-f", id) === id);
  };
  // The database lease is acquired before recovering an orphaned command.
  clean();
  // A killed host can leave the disposable source behind. Remove it only
  // after the project container is gone. Persistent cache is never scanned.
  for (const item of readdirSync(state, { withFileTypes: true })) {
    if (item.isDirectory() && /^stage-[A-Za-z0-9]{6}$/.test(item.name))
      remove(join(state, item.name));
  }
  await preflight(
    dockerRunner(image),
    Object.values(commands).map((p) => ({ ...p, cwd: "." })),
  );
  let active = false,
    broken = false;
  return async (
    profile: string,
    args: string[],
    files: Files,
    signal: AbortSignal,
    recheck: () => Promise<void>,
  ) => {
    check(!active && !broken && Object.hasOwn(commands, profile));
    const p = commands[profile]!;
    check(!args.length || p.extra === true);
    const stage = mkdtempSync(join(state, "stage-"));
    active = true;
    try {
      for (const [file, f] of files) {
        pathAllowed(file);
        check(!persist.includes(file.split("/")[0]!));
        const dest = join(stage, file);
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        writeFileSync(dest, f.text, {
          flag: "wx",
          mode: f.executable ? 0o700 : 0o600,
        });
      }
      for (const dir of persist) mkdirSync(join(stage, dir), { mode: 0o700 });
      await recheck();
      signal.throwIfAborted();
      const id = control(
        "create",
        "--name",
        name,
        "--label",
        "studio=" + hash(state),
        "--pull=never",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--no-healthcheck",
        "--network=" + (p.network ?? "none"),
        "--user=" + process.getuid!() + ":" + process.getgid!(),
        "--cpus=2",
        "--memory=2g",
        "--memory-swap=2g",
        "--pids-limit=128",
        "--log-driver=none",
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,size=256m,mode=1777",
        "--env",
        "HOME=/tmp",
        "--mount",
        "type=bind,source=" + stage + ",target=/src",
        ...mounts,
        "--workdir=/src",
        "--entrypoint=/usr/bin/timeout",
        image,
        "-k",
        "3",
        String(seconds),
        p.exe,
        ...p.args,
        ...args,
      );
      check(/^[0-9a-f]{64}$/.test(id));
      await recheck();
      signal.throwIfAborted();
      const output = await new Promise<string>((resolve, reject) => {
        const proc = spawn(docker, ["start", "-a", id], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let size = 0,
          stopped = false;
        const chunks: Buffer[] = [];
        const stop = () => {
          stopped = true;
          proc.kill("SIGKILL");
        };
        const timer = setTimeout(stop, (seconds + 15) * 1000);
        signal.addEventListener("abort", stop, { once: true });
        const collect = (b: Buffer) => {
          size += b.length;
          if (size > 1048576) stop();
          else chunks.push(b);
        };
        proc.stdout.on("data", collect);
        proc.stderr.on("data", collect);
        proc.once("error", reject);
        proc.once("close", () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", stop);
          if (stopped) reject(Error("Command interrupted"));
          else
            resolve(
              Buffer.concat(chunks)
                .toString("utf8")
                .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, " ")
                .slice(-12000),
            );
        });
      });
      const info = JSON.parse(
        control("inspect", "--format", "{{json .State}}", id),
      );
      check(info.Status === "exited" && !info.Error);
      const exit = Number(info.ExitCode);
      // The process group has exited. Only read a single regular file through
      // the same descriptor-based importer as the initial manifest.
      const lock =
        p.lockfile && exit === 0
          ? load(stage, ["package-lock.json"]).get("package-lock.json")?.text
          : undefined;
      return { exit, output, lock };
    } finally {
      try {
        clean();
        remove(stage);
        active = false;
      } catch {
        broken = true;
        throw Error("Command cleanup unconfirmed");
      }
    }
  };
}
