import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
const cwd = fileURLToPath(new URL("..", import.meta.url));
if (
  process.platform !== "linux" ||
  process.getuid() === 0 ||
  !existsSync("/sys/fs/cgroup/cgroup.controllers") ||
  !existsSync("/usr/bin/bwrap") ||
  !process.env.XDG_RUNTIME_DIR
) {
  console.error(
    "Requires a non-root Linux systemd session, cgroup v2 and /usr/bin/bwrap (bubblewrap). No service installed.",
  );
  process.exitCode = 1;
} else {
  const npm = (...args) =>
    execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
      cwd,
      stdio: "inherit",
    });
  if (!existsSync(cwd + "/node_modules/@hagent/sandbox-manager"))
    npm("ci", "--ignore-scripts", "--no-audit");
  npm("run", "build");
  execFileSync(
    process.execPath,
    ["packages/sandbox-manager/dist/cli.js", "setup"],
    { cwd, stdio: "inherit" },
  );
}
