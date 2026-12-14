import { chromium } from "playwright";
import { openProject } from "../apps/studio/service.mjs";
import { setTimeout as wait } from "node:timers/promises";
import { fixture, submission } from "./studio-fixture.mjs";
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
async function historyTest(f) {
  const host = await openProject(f.p, f.state);
  const thread = submission("fixture").thread;
  const text = (i) => "history-" + i;
  try {
    for (let i = 1; i <= 33; i++) {
      const req = submission(text(i), thread);
      await host.submit(req);
      while ((await host.snapshot(req)).active) await wait(10);
    }
  } finally {
    await host.close();
  }
  const server = await f.start();
  await login(server);
  await page.click("#threads button");
  await page.click("#more");
  await done(text(1));
  const first = page;
  async function verify(count) {
    await first.getByText(text(count), { exact: true }).waitFor();
    assert.deepEqual(
      await first.locator(".question").allTextContents(),
      Array.from({ length: count }, (_, i) => text(i + 1)),
    );
    assert.equal(await first.isVisible("#more"), false);
  }
  await verify(33);
  await send(text(34));
  await done(text(34));
  await verify(34);
  // Stop polling while another tab pushes a whole page out of view.
  await first.clock.install();
  await first.clock.pauseAt(new Date(Date.now() + 1000));
  await login(server);
  await page.click("#threads button");
  await done(text(34));
  for (let i = 35; i <= 67; i++) {
    await send(text(i));
    await done(text(i));
  }
  await first.clock.resume();
  await verify(67);
  await page.click("#more");
  await page.getByText(text(4), { exact: true }).waitFor();
  await page.click("#more");
  await page.getByText(text(1), { exact: true }).waitFor();
  assert.deepEqual(
    await page.locator(".question").allTextContents(),
    await first.locator(".question").allTextContents(),
  );
  await page.close();
  await first.close();
  await f.stop();
  console.log("Studio history OK: 33, 34 and 67 rows across tabs");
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
  if (!full) {
    await page.close();
    await f.stop();
    const historyFixture = fixture();
    // The history case uses a fresh project with no other threads.
    try {
      await historyTest(historyFixture);
    } finally {
      await historyFixture.clean();
    }
  }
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
