import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright";
import { preview } from "./web-fixture.mjs";
import { serve } from "../apps/development/server.mjs";

const dir = mkdtempSync(join(tmpdir(), "development-"));
const root = join(dir, "source"),
  state = join(dir, "state"),
  clean = join(dir, "clean");
mkdirSync(state, { mode: 0o700 });
cpSync("apps/development/sample", root, { recursive: true });
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" });
git(root, "init", "-q");
git(root, "add", ".");
git(
  root,
  "-c",
  "user.name=Fixture",
  "-c",
  "user.email=fixture@example.invalid",
  "commit",
  "-qm",
  "baseline",
);
git(dir, "clone", "-q", root, clean);
const config = JSON.parse(
  readFileSync("apps/development/example.json", "utf8"),
);
config.root = root;
const full = process.argv.includes("--docker");
if (full) {
  config.image = process.env.HARGENESS_IMAGE;
  assert.ok(config.image);
} else config.commands = {};
const browser = await chromium.launch(
  process.env.CHROMIUM_PATH
    ? { executablePath: process.env.CHROMIUM_PATH }
    : {},
);
let app;
try {
  const start = async () => {
    const { origin, token } = await preview();
    app = await serve({ config, state, origin, token });
    const page = await browser.newPage();
    page.setDefaultTimeout(20000);
    await page.goto(origin);
    await page.fill("#key", token);
    await page.click("#login button");
    await page.locator("#desk").waitFor();
    return page;
  };
  const page = await start();
  await page.click("#sample");
  await page.click("#submit");
  for (const expected of full ? ["test", "edit", "build", "test"] : ["edit"]) {
    const button = page.getByRole("button", { name: "承認", exact: true });
    await button.waitFor();
    const plan = await page.locator("#approval pre").innerText();
    if (expected === "edit") {
      assert.match(plan, /diff --git/);
      assert.match(plan, /b, 0/);
    } else {
      assert.ok(plan.includes('"command": "' + expected + '"'));
      assert.ok(plan.includes(config.image));
    }
    const previous = await button.elementHandle();
    await button.click();
    await previous.waitForElementState("hidden");
  }
  await page.locator(".patch").waitFor();
  const answer = await page.locator(".answer").innerText();
  assert.match(answer, full ? /ビルド・テスト成功/ : /テスト未実行/);
  if (full)
    assert.deepEqual(
      await page.locator(".answer details summary").allTextContents(),
      ["test · 終了コード 1", "build · 終了コード 0", "test · 終了コード 0"],
    );
  await page.locator(".patch").click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "パッチを保存" }).click();
  const file = join(dir, "fix.patch");
  await (await download).saveAs(file);
  git(clean, "apply", "--check", file);
  git(clean, "apply", file);
  assert.equal(git(clean, "diff", "--name-only").trim(), "sum.mjs");
  assert.equal(git(root, "status", "--porcelain"), "");
  assert.ok(readFileSync(join(clean, "sum.mjs"), "utf8").includes("a + b, 0"));
  await page.close();
  await app.close();
  const db = new DatabaseSync(join(state, config.id + ".sqlite"), {
    readOnly: true,
  });
  const operations = db
    .prepare("select state,result from ops order by rowid")
    .all();
  assert.ok(operations.every((o) => o.state === "ok"));
  const results = operations.map((o) => JSON.parse(o.result).value);
  if (full) {
    assert.equal(results.length, 4);
    assert.equal(results[0].exit, 1);
    assert.match(results[0].output, /Reduce of empty array/);
    assert.equal(results[2].exit, 0);
    assert.match(results[2].output, /bundle built/);
    assert.equal(results[3].exit, 0);
    assert.match(results[3].output, /sum tests passed/);
  }
  db.close();
  const next = await start();
  const label = await next.locator("#recent option").first().textContent();
  assert.match(label, /差分あり/);
  assert.ok(label.includes("操作完了 " + (full ? 4 : 1)));
  await next.click("#lookup");
  await next.locator(".patch").waitFor();
  await next.locator(".patch").click();
  await next.locator(".answer pre.changes").waitFor();
  assert.equal(
    await next.locator(".answer pre.changes").textContent(),
    readFileSync(file, "utf8"),
  );
  console.log(
    "Development OK:",
    full ? "test 1 -> edit -> build 0 -> test 0" : "edit without shell",
    "Git apply, original clean, restart and patch retrieval",
  );
} finally {
  await browser.close();
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
}
