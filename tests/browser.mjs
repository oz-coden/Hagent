import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { serveWeb } from "@hargeness/interface-web";
import { shell } from "@hargeness/tool-shell";

test(
  "browser → synthetic provider → real shell survives tab closure and supports follow-up, download and cancellation",
  { timeout: 45000 },
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "hargeness-browser-"));
    const gate = Promise.withResolvers(),
      ready = Promise.withResolvers(),
      written = Promise.withResolvers();
    const source = "export const double = x => x * 2;\n";
    const terminal = shell({ cwd, env: { PATH: process.env.PATH } });
    const errors = [];
    const host = await serveWeb({
      onError: (error) => errors.push(error),
      agent({ publish, prompt }) {
        return {
          model: "offline",
          tools: [terminal],
          provider: {
            capabilities: { streaming: true, tools: true },
            async generate({ messages, onText, signal }) {
              if (prompt === "停止") {
                onText("処理中");
                await new Promise((_, reject) =>
                  signal.addEventListener(
                    "abort",
                    () => reject(signal.reason),
                    { once: true },
                  ),
                );
              }
              if (messages.at(-1).role === "tool") {
                assert.equal(JSON.parse(messages.at(-1).text).code, 0);
                if (prompt === "関数を作成") {
                  publish("関数.mjs", await readFile(join(cwd, "double.mjs")));
                  written.resolve();
                  await ready.promise;
                  return { text: "作成完了" };
                }
                return { text: "検証完了" };
              }
              if (prompt === "関数を作成") {
                onText("実装中");
                await gate.promise;
                return {
                  text: "実装中",
                  calls: [
                    {
                      id: "create",
                      name: "shell",
                      args: {
                        command:
                          "printf '%s\\n' 'export const double = x => x * 2;' > double.mjs && echo created",
                      },
                    },
                  ],
                };
              }
              assert.equal(messages.at(-2).text, "作成完了");
              assert.equal(messages.at(-3).role, "tool");
              return {
                text: "",
                calls: [
                  {
                    id: "verify",
                    name: "shell",
                    args: {
                      command: `node --input-type=module -e "import {double} from './double.mjs'; if(double(4)!==8) process.exit(1);console.log('PASS')"`,
                    },
                  },
                ],
              };
            },
          },
        };
      },
    });
    const browser = await chromium.launch(
      process.env.CHROME_PATH
        ? { executablePath: process.env.CHROME_PATH }
        : { channel: "chrome" },
    );
    t.after(async () => {
      gate.resolve();
      ready.resolve();
      await browser.close();
      await host.close();
      await rm(cwd, { recursive: true, force: true });
    });
    const open = async () => {
      const page = await browser.newPage();
      page.setDefaultTimeout(6000);
      page.on("pageerror", (error) => errors.push(error));
      await page.goto(host.url);
      await page.getByText("接続済み").waitFor();
      assert.equal(new URL(page.url()).hash, "");
      return page;
    };
    async function send(page, text) {
      await page.getByRole("textbox").fill(text);
      await page.locator("#send").click();
    }
    const first = await open();
    await send(first, "関数を作成");
    await first.getByText("実装中").waitFor();
    await first.close();
    gate.resolve();
    await written.promise;
    assert.equal(await readFile(join(cwd, "double.mjs"), "utf8"), source);
    const page = await open();
    await page.locator("nav button").click();
    await page.getByText("実行中", { exact: true }).waitFor();
    await page.locator("summary").click();
    await page.getByText(/created/).waitFor();
    await send(page, "テストして");
    await page.getByText("待機中").waitFor();
    ready.resolve();
    await page.getByText("検証完了").waitFor();
    await page.locator("summary").last().click();
    await page.getByText(/PASS/).waitFor();
    await page.locator(".file").click();
    await page.locator("dialog").waitFor();
    assert.equal(await page.locator("dialog pre").textContent(), source);
    const download = page.waitForEvent("download");
    await page.getByRole("link", { name: "ダウンロード" }).click();
    const file = await download;
    assert.equal(file.suggestedFilename(), "関数.mjs");
    assert.equal(await readFile(await file.path(), "utf8"), source);
    await page.locator("#close").click();
    await page.setViewportSize({ width: 375, height: 740 });
    await page.locator("#menu").click();
    await page.locator("#new").click();
    await send(page, "停止");
    await page.getByText("処理中").waitFor();
    await page.getByRole("button", { name: "取り消す" }).click();
    await page.getByText("取消済み").waitFor();
    await page.reload();
    await page.getByText("取消済み").waitFor();
    await page.locator("#menu").click();
    await page.locator("nav button").filter({ hasText: "関数を作成" }).click();
    await page.getByText("検証完了").waitFor();
    assert.equal(
      await page.evaluate(() => document.body.scrollWidth <= innerWidth),
      true,
    );
    assert.deepEqual(errors, []);
  },
);
