import { chromium } from "playwright";
import { fixture } from "./studio-fixture.mjs";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

const full = process.argv.includes("--docker");
const f = fixture(full);
const browser = await chromium.launch(
  process.env.CHROMIUM_PATH
    ? { executablePath: process.env.CHROMIUM_PATH }
    : {},
);
let page;
const errors = [];
async function login(server) {
  page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
  page.on("pageerror", (e) => errors.push(e));
  page.setDefaultTimeout(90000);
  await page.goto(server.origin);
  await page.fill("#key", server.token);
  await page.click("#login button");
  await page.waitForSelector("#send:enabled");
}
async function send(prompt) {
  await page.fill("#prompt", prompt);
  await page.click("#send");
}
async function done(text) {
  await page
    .locator("article[data-status=done]")
    .filter({ hasText: text })
    .last()
    .waitFor();
}
try {
  let server = await f.start();
  await login(server);
  await send("/prepare");
  await done(full ? "ビルドしました" : "空入力を修正");
  const download = page.waitForEvent("download");
  await page.getByText("差分を保存").first().click();
  const patch = readFileSync(await (await download).path(), "utf8");
  assert.match(patch, /a \+ b, zero/);
  if (full) assert.match(patch, /package-lock.json/);
  await page.selectOption("#route", "demo-alt");
  await send("/wait");
  await page.locator("#stop").waitFor();
  await page.close();
  await login(server);
  await page.locator("#threads button").first().click();
  await done("待機が完了");
  assert.match(await page.locator("article").last().innerText(), /demo-alt/);
  await page.close();
  await f.stop();
  server = await f.start();
  await login(server);
  await page.locator("#threads button").first().click();
  await done("待機が完了");
  await send("/recall");
  await done("直前の依頼　/wait");
  await send("/verify");
  await done(full ? "テスト合格" : "変更をコミット");
  await send("/publish");
  await done("リモートの参照を取得");
  const git = (...args) =>
    execFileSync("git", ["--git-dir=" + f.remote, ...args], {
      encoding: "utf8",
    });
  assert.match(git("show", "work/empty:sum.mjs"), /a \+ b, zero/);
  if (full) {
    assert.match(git("show", "work/empty:package-lock.json"), /numbers/);
    assert.match(
      readFileSync(join(f.state, "sample/cache/dist/sum.mjs"), "utf8"),
      /a \+ b, zero/,
    );
  }
  assert.doesNotMatch(
    readFileSync(join(f.p.root, "sum.mjs"), "utf8"),
    /a \+ b, zero/,
  );
  await page.click("#new");
  await send("/recall");
  await done("直前の依頼　なし");
  await page.setViewportSize({ width: 390, height: 760 });
  await page.selectOption("#project", "second");
  await page.waitForSelector(".empty");
  assert.equal(await page.locator("#threads button").count(), 0);
  await send("/status");
  await done('"branch":"main"');
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    true,
  );
  assert.deepEqual(errors, []);
  console.log(
    "Studio OK:",
    full
      ? "offline npm install → build → restart → test"
      : "edit without commands",
    "→ commit → push/fetch to bare fixture; reconnect, context, project isolation, mobile",
  );
} catch (e) {
  console.error(
    await page
      ?.locator("body")
      .innerText({ timeout: 1500 })
      .catch(() => ""),
  );
  throw e;
} finally {
  await browser.close();
  await f.clean();
}
