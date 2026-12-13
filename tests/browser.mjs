import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createAgent } from "hargeness";
import { demo, square } from "../apps/local/demo.mjs";
import { preview } from "./web-fixture.mjs";
const agent = createAgent({ provider: demo, model: "demo", tools: [square] });
const { web, origin, token } = await preview();
const browser = await chromium.launch(
  process.env.CHROMIUM_PATH
    ? { executablePath: process.env.CHROMIUM_PATH }
    : {},
);
try {
  await web.start({ agent, session: "local", mode: "preview" });
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(origin);
  await page.fill("#key", token);
  await page.click("#login button");
  await page.click("#sample");
  await page.click("#submit");
  await page.getByText("計算結果は 144 です。").waitFor();
  await page.setViewportSize({ width: 360, height: 720 });
  await page.fill("#text", "<img src=x onerror=alert(1)>");
  await page.click("#submit");
  await page.locator("article.answer").filter({ hasText: "<img" }).waitFor();
  assert.equal(await page.locator("img").count(), 0);
  await page.fill("#text", "/wait");
  await page.click("#submit");
  await page.getByText("実行中…").first().waitFor();
  await page.click("#stop");
  await page
    .locator("article.answer")
    .filter({ hasText: "取消済み" })
    .waitFor();
  assert.equal(
    await page.evaluate(() => document.body.scrollWidth > innerWidth),
    false,
  );
  assert.deepEqual(errors, []);
  console.log("Browser OK: login, tool, inert markup, narrow screen, cancel");
} finally {
  await browser.close();
  await web.close();
  await agent.close();
}
