import { execFileSync } from "node:child_process";
import { cpSync, readFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { preview } from "./web-fixture.mjs";
import { studio } from "../apps/studio/server.mjs";
export function fixture(full = false) {
  const root = mkdtempSync(join(tmpdir(), "studio-"));
  const state = join(root, "state");
  const remote = join(root, "remote.git");
  mkdirSync(state, { mode: 0o700 });
  execFileSync("git", ["init", "--bare", "-q", remote]);
  const p = JSON.parse(readFileSync("apps/studio/example.json")).projects[0];
  p.root = join(root, "source");
  cpSync("apps/studio/sample", p.root, { recursive: true });
  if (full) p.image = process.env.HARGENESS_IMAGE;
  else p.commands = {};
  p.remote = { url: remote, push: true };
  const second = { ...p, id: "second", commands: {}, remote: undefined };
  let app;
  return {
    p,
    root,
    second,
    state,
    remote,
    async start() {
      const { token, origin } = await preview();
      app = await studio({ projects: [p, second], token, origin, state });
      return { token, origin };
    },
    async stop() {
      await app?.close();
    },
    async clean() {
      await app?.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
export const submission = (prompt, thread = randomUUID()) => ({
  prompt,
  thread,
  contextTurns: 6,
  intent: randomUUID(),
  route: "demo",
});
