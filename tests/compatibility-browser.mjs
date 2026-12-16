import { chromium } from "playwright-core";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
const browser = await chromium.launch(
  process.env.CHROME_PATH
    ? { executablePath: process.env.CHROME_PATH }
    : { channel: "chrome" },
);
try {
  for (const width of [360, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    page.setDefaultTimeout(4000);
    await page.goto(pathToFileURL(resolve("artifacts/pages/index.html")).href);
    const current = await page.locator("#core").inputValue();
    assert.equal(
      await page.locator("#cmd").textContent(),
      "npm install @hagent/core@" + current,
    );
    await page.locator("#search").fill("weather");
    assert.equal(await page.locator("tbody tr").count(), 1);
    await page.getByRole("checkbox").check();
    assert.match(
      await page.locator("#cmd").textContent(),
      /@hagent\/tool-weather@/,
    );
    await page.locator("#core").selectOption({ index: 1 });
    assert.ok(
      (await page.locator("#cmd").textContent()).startsWith(
        "npm install @hagent/core@" +
          (await page.locator("#core").inputValue()),
      ),
    );
    await page.locator("#clear").click();
    assert.equal(await page.locator("input:checked").count(), 0);
    await page.locator("#search").fill("");
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    console.log("Verified compatibility page", width);
  }
} finally {
  await browser.close();
}
