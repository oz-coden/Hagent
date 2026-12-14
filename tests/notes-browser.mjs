import { chromium } from "playwright";
import { fixture } from "./studio-fixture.mjs";
import assert from "node:assert/strict";
const f = fixture();
let browser;
try {
  const { origin, token } = await f.start();
  browser = await chromium.launch(
    process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH }
      : {},
  );
  const page = await browser.newPage({ viewport: { width: 390, height: 780 } });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e));
  await page.goto(origin);
  await page.fill("#key", token);
  await page.click("#login button");
  await page.waitForSelector("#send:enabled");
  await page.click("#notes");
  await page.fill("#noteText", "A <em>plain</em>");
  await page.click("#noteSave");
  const card = page.locator("#noteList section");
  await card.waitFor();
  assert.equal(await card.locator("em").count(), 0);
  await page.fill("#noteFilter", "absent");
  await page.getByText("該当する記憶はありません").waitFor();
  await page.fill("#noteFilter", "plain");
  await card.getByText("編集").click();
  await page.fill("#noteText", "B updated");
  await page.click("#noteSave");
  await card.getByText("B updated").waitFor();
  await card.getByText("次の依頼に添付").click();
  assert.match(await page.innerText("#attachment"), /B updated/);
  await page.fill("#prompt", "/status");
  await page.click("#send");
  await page.waitForSelector("article[data-status=done]");
  assert.equal(await page.isVisible("#attachment"), false);
  await page.getByText("実行記録").click();
  await page
    .getByText(/tokens/)
    .first()
    .waitFor();
  await page.click("#dismiss");
  await page.click("#notes");
  page.once("dialog", (d) => d.accept());
  await card.getByText("削除").click();
  await page.getByText("該当する記憶はありません").waitFor();
  await page.click("#closeNotes");
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    true,
  );
  assert.deepEqual(errors, []);
  console.log(
    "Studio notes OK: search, edit, attach once, inspect cost, delete, mobile",
  );
} finally {
  await browser?.close();
  await f.clean();
}
