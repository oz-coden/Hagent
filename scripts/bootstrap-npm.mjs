import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  configure,
  registrations,
  registrationStatus,
  registry,
  repository,
  reservation,
  workflow,
} from "./npm-registration.mjs";

const read = (path) =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));

async function inspect(pack) {
  const manifest = read(
    "../packages/" + pack.name.slice("@hagent/".length) + "/package.json",
  );
  assert(
    manifest.name === pack.name &&
      manifest.version === pack.version &&
      manifest.publishConfig?.access === "public" &&
      manifest.publishConfig.registry === registry &&
      !manifest.private,
    "Review the release plan for " + pack.name,
  );
  const response = await fetch(registry + pack.name.replace("/", "%2f"), {
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(20000),
  });
  assert(
    response.ok || response.status === 404,
    "Cannot check " + pack.name + ": HTTP " + response.status,
  );
  const data = response.ok ? await response.json() : null;
  return { ...pack, status: registrationStatus(pack, data) };
}

export async function listPublishers(cli, cwd, name, endpoint) {
  const child = fork(
    cli,
    ["trust", "list", name, "--json", "--registry=" + endpoint],
    {
      cwd,
      stdio: ["inherit", "inherit", "inherit", "ipc"],
      execArgv: [
        "--import",
        new URL("./npm-publisher-output.mjs", import.meta.url).href,
      ],
    },
  );
  const results = [];
  child.on("message", (message) => results.push(message));
  const [status] = await once(child, "close");
  assert(
    status === 0 && results.length === 1 && Array.isArray(results[0]),
    "Could not verify Trusted Publishing for " +
      name +
      ". Complete npm authentication and rerun.",
  );
  return results[0];
}

function operator(cwd, first) {
  const cli = process.env.npm_execpath;
  assert(
    cli && isAbsolute(cli) && /[\\/]npm-cli\.js$/.test(cli),
    "Use npm run bootstrap:npm",
  );
  assert(
    process.stdin.isTTY && process.stdout.isTTY,
    "Run from an interactive terminal for npm 2FA",
  );
  const npm = (args, interactive = false) => {
    const result = spawnSync(
      process.execPath,
      [cli, ...args, "--registry=" + registry],
      {
        cwd,
        encoding: "utf8",
        stdio: interactive ? "inherit" : ["inherit", "pipe", "inherit"],
      },
    );
    if (result.error) throw result.error;
    if (result.status !== 0)
      throw Error(
        "npm " +
          args.slice(0, 2).join(" ") +
          " failed. Check the npm account and rerun.",
      );
    return result.stdout?.trim();
  };
  assert.equal(
    npm(["--version"]),
    "11.21.3",
    "Run npx --yes npm@11.21.3 run bootstrap:npm -- --apply",
  );
  const scope = npm(["config", "get", "@hagent:registry"]);
  assert(
    scope === "undefined" || scope === registry,
    "Check the custom @hagent registry",
  );
  const grant = (name) => [
    "trust",
    "github",
    name,
    "--repo=" + repository,
    "--file=" + workflow,
    "--allow-publish",
    "--yes",
  ];
  const preview = JSON.parse(npm([...grant(first), "--dry-run", "--json"]));
  assert(
    preview.package === first &&
      preview.file === workflow &&
      preview.repository === repository &&
      !preview.environment,
  );
  assert.deepEqual(preview.permissions, ["createPackage"]);
  let account;
  try {
    account = npm(["whoami"]);
  } catch {
    npm(["login"], true);
    account = npm(["whoami"]);
  }
  assert(account, "Expected an authenticated npm account");
  console.log("npm account:", account);
  return {
    stages: (name) => JSON.parse(npm(["stage", "list", name, "--json"])),
    publishers: (name) => listPublishers(cli, cwd, name, registry),
    async reserve(name) {
      console.log(
        "Reserving",
        name,
        "without source files. Never approve this stage.",
      );
      writeFileSync(
        join(cwd, "package.json"),
        JSON.stringify({
          name,
          version: reservation,
          description:
            "Temporary name reservation for Hagent. Do not approve this stage.",
        }),
      );
      npm(
        [
          "stage",
          "publish",
          ".",
          "--access=public",
          "--tag=bootstrap",
          "--ignore-scripts",
        ],
        true,
      );
      await wait(2000);
    },
    async trust(name) {
      console.log(
        "Granting",
        repository,
        workflow,
        "direct publish permission for",
        name,
      );
      npm(grant(name), true);
      await wait(2000);
    },
  };
}

async function main(args) {
  assert(
    !args.length || (args.length === 1 && args[0] === "--apply"),
    "Use npm run bootstrap:npm [-- --apply]",
  );
  const tag = "v" + read("../package.json").version;
  const entries = await Promise.all(registrations(tag).map(inspect));
  console.log(tag, repository, workflow);
  for (const p of entries) console.log(p.name, p.version, p.status);
  if (!args.length) {
    console.log("Preview only. No login or publisher changes.");
    return;
  }
  const first = entries.find((p) => p.status !== "published");
  if (!first) return console.log("No new packages to configure.");
  const cwd = mkdtempSync(join(tmpdir(), "hagent-npm-"));
  try {
    await configure(entries, operator(cwd, first.name));
    console.log(
      "Publishers verified. Keep bootstrap stages pending. Do NOT approve them.",
    );
    console.log(
      "Publish the GitHub Release within 2 days. Reject only bootstrap stages after verification.",
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main(process.argv.slice(2));
