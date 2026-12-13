import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { check, materialize, remove, temporary, type Files } from "./files.js";

export type Command = { exe: string; args: string[]; cwd: string };
export const limits = {
  seconds: 60,
  cpu: 1,
  memoryMiB: 1024,
  pids: 64,
  workMiB: 256,
  outputBytes: 1048576,
  network: "none",
};
const docker = "/usr/bin/docker";
const env = { PATH: "/usr/bin:/bin", HOME: "/nonexistent", LANG: "C" };
const control = (...args: string[]) =>
  execFileSync(docker, args, {
    encoding: "utf8",
    env,
    timeout: 10000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const entry =
  'set -eu; mkdir /work/project; cp -R /src/. /work/project/; chmod -R u+w /work/project; cd "/work/project/$1"; shift; exec "$@"';

export function dockerRunner(image: string) {
  check(/^sha256:[a-f0-9]{64}$/.test(image));
  const meta = JSON.parse(control("image", "inspect", image))[0];
  check(
    meta.Id === image &&
      meta.Os === "linux" &&
      !Object.keys(meta.Config.Volumes ?? {}).length,
  );
  let broken = false;
  async function run(
    files: Files,
    cmd: Command,
    signal: AbortSignal,
    recheck: () => Promise<void>,
  ) {
    check(!broken);
    const dir = temporary(),
      src = join(dir, "src"),
      name = "hargeness-" + randomUUID();
    let id = "";
    try {
      materialize(src, files);
      await recheck();
      signal.throwIfAborted();
      id = control(
        "create",
        "--pull=never",
        "--name",
        name,
        "--network=none",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--read-only",
        "--user=65534:65534",
        "--workdir=/work",
        "--pids-limit=64",
        "--cpus=1",
        "--memory=1g",
        "--memory-swap=1g",
        "--log-driver=none",
        "--no-healthcheck",
        "--ulimit=nofile=256:256",
        "--ipc=private",
        "--mount",
        "type=bind,source=" + src + ",target=/src,readonly",
        "--tmpfs",
        "/work:rw,nosuid,nodev,size=256m,mode=1777",
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,size=64m,mode=1777",
        "--env",
        "HOME=/tmp",
        "--entrypoint=/usr/bin/timeout",
        image,
        "-k",
        "2",
        "60",
        "/bin/sh",
        "-c",
        entry,
        "worker",
        cmd.cwd,
        cmd.exe,
        ...cmd.args,
      );
      check(/^[a-f0-9]{64}$/.test(id));
      await recheck();
      signal.throwIfAborted();
      const output = await new Promise<string>((resolve, reject) => {
        const proc = spawn(docker, ["start", "--attach", id], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const chunks: Buffer[] = [];
        let bytes = 0,
          stopped = false;
        function cancel() {
          stopped = true;
          proc.kill("SIGKILL");
        }
        const timer = setTimeout(cancel, 65000);
        signal.addEventListener("abort", cancel, { once: true });
        function collect(b: Buffer) {
          bytes += b.length;
          if (bytes > limits.outputBytes) cancel();
          else chunks.push(b);
        }
        proc.stdout.on("data", collect);
        proc.stderr.on("data", collect);
        proc.once("error", reject);
        proc.once("close", () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", cancel);
          if (stopped) reject(Error("Execution interrupted"));
          else
            resolve(
              Buffer.concat(chunks)
                .toString("utf8")
                .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, " "),
            );
        });
      });
      const state = JSON.parse(
        control("inspect", "--format", "{{json .State}}", id),
      );
      check(state.Status === "exited" && !state.Error);
      return { exit: state.ExitCode as number, output: output.slice(-16000) };
    } finally {
      try {
        if (id) check(control("rm", "--force", id) === id);
        else if (control("ps", "-aq", "--filter", "name=^/" + name + "$"))
          control("rm", "--force", name);
      } catch {
        broken = true;
        throw Error("Container cleanup unconfirmed");
      } finally {
        remove(dir);
      }
    }
  }
  return run;
}

export async function preflight(
  run: ReturnType<typeof dockerRunner>,
  commands: Command[],
) {
  const result = await run(
    new Map([["probe", { text: "ok", executable: false }]]),
    {
      exe: "/bin/sh",
      args: [
        "-ec",
        `test "$(id -u)" = 65534
 test "$(cat probe)" = ok
 test ! -w /src/probe
 test ! -w /etc
 test ! -e /var/run/docker.sock
 test "$(ls /sys/class/net)" = lo
 grep -Eq '^NoNewPrivs:[[:space:]]+1' /proc/self/status
 grep -Eq '^Seccomp:[[:space:]]+2' /proc/self/status
 test "$(cat /sys/fs/cgroup/pids.max)" = 64
 test "$(cat /sys/fs/cgroup/memory.max)" = 1073741824
 test "$(cat /sys/fs/cgroup/cpu.max)" = '100000 100000'
 for file in "$@"; do test -x "$file"; done
 echo ready`,
        "probe",
        ...commands.map((c) => c.exe),
      ],
      cwd: ".",
    },
    AbortSignal.timeout(30000),
    async () => {},
  );
  check(result.exit === 0 && result.output.trim() === "ready");
}
