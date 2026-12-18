import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { serveWeb } from "@hagent/interface-web";
import { shell } from "@hagent/tool-shell";

test(
  "browser → synthetic provider → real shell survives tab closure and supports follow-up, download and cancellation",
  { timeout: 45000 },
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "hagent-browser-"));
    const gate = Promise.withResolvers(),
      ready = Promise.withResolvers(),
      written = Promise.withResolvers();
    const source = "export const double = x => x * 2;\n";
    const terminal = shell({ cwd, env: { PATH: process.env.PATH } });
    const errors = [];
    const host = await serveWeb({
      onError: (error) => errors.push(error),
      agent({ publish, prompt, onReasoning }) {
        return {
          model: "offline",
          tools: [terminal],
          provider: {
            capabilities: { streaming: true, tools: true },
            async generate({ messages, onText, signal }) {
              const prompt = messages.findLast((m) => m.role === "user").text;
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
                onReasoning("計算の準備中");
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
    await first.locator(".activity[open] .reasoning").waitFor();
    await first.close();
    gate.resolve();
    await written.promise;
    assert.equal(await readFile(join(cwd, "double.mjs"), "utf8"), source);
    const page = await open();
    await page.locator("nav button").click();
    await page.getByText("実行中", { exact: true }).waitFor();
    await page.locator("#timeline .activity[open] .tool summary").click();
    await page.getByText(/created/).waitFor();
    await send(page, "テストして");
    await page.getByText(/テストして/).waitFor();
    assert.equal(await page.locator("article").count(), 1);
    ready.resolve();
    await page.getByText("検証完了").waitFor();
    assert.equal(await page.locator("#timeline .activity[open]").count(), 0);
    await page.locator("#timeline .activity > summary").last().click();
    await page.locator("#timeline .tool summary").last().click();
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

test("temporary image chat never persists and can be discarded", async (t) => {
  const map = new Map(),
    requests = [];
  const host = await serveWeb({
    store: map,
    agent: ({ temporary }) => {
      assert.equal(temporary, true);
      return {
        model: "default",
        vision: () => "vision",
        provider: {
          capabilities: { tools: true, streaming: false },
          async generate(req) {
            requests.push(req);
            return { text: "画像を確認しました" };
          },
        },
      };
    },
  });
  t.after(() => host.close());
  const browser = await chromium.launch(
    process.env.CHROME_PATH
      ? { executablePath: process.env.CHROME_PATH }
      : { channel: "chrome" },
  );
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(host.url);
  await page.locator("#temp").click();
  await page.locator("#image").setInputFiles({
    name: "test.png",
    mimeType: "image/png",
    buffer: Buffer.from("test"),
  });
  await page.getByRole("textbox").fill("説明して");
  await page.locator("#send").click();
  await page.getByText("画像を確認しました").waitFor();
  assert.equal(requests[0].model, "vision");
  assert.equal(requests[0].messages[0].images[0].name, "test.png");
  assert.equal(map.size, 0);
  await page.reload();
  await page.getByText("画像を確認しました").waitFor();
  await page.locator("#forget").click();
  await page.getByText("何を依頼しますか？").waitFor();
  assert.equal(await page.locator("nav button").count(), 0);
});

import { identity } from "@hagent/identity";
import { randomBytes } from "node:crypto";
test(
  "password sessions isolate two browsers, logout and local exchange",
  { timeout: 45000 },
  async (t) => {
    const users = identity({ pepper: randomBytes(32) });
    const owner = await users.setup("owner", "example-owner");
    const other = await users.create(owner.id, "guest", "example-guest");
    const host = await serveWeb({
      auth: { ...users, canUse: () => true },
      agent: ({ userId }) => ({
        model: "offline",
        provider: {
          capabilities: { streaming: false, tools: false },
          async generate() {
            return {
              text: userId === owner.id ? "owner reply" : "guest reply",
            };
          },
        },
      }),
    });
    t.after(() => host.close());
    const browser = await chromium.launch(
      process.env.CHROME_PATH
        ? { executablePath: process.env.CHROME_PATH }
        : { channel: "chrome" },
    );
    t.after(() => browser.close());
    const a = await browser.newPage(),
      b = await browser.newPage({ viewport: { width: 390, height: 780 } });
    for (const [page, name] of [
      [a, "owner"],
      [b, "guest"],
    ]) {
      await page.goto(host.url);
      await page.fill("#username", name);
      await page.fill("#password", "example-" + name);
      await page.click("#login button");
      await page.fill("textarea", name + " private");
      await page.click("#send");
      await page
        .getByText(name + " reply", { exact: true })
        .waitFor({ timeout: 6000 });
    }
    assert.ok(!(await b.locator("body").innerText()).includes("owner private"));
    assert.ok(!(await a.locator("body").innerText()).includes("guest private"));
    await a.click("#logout");
    await a.locator("#username").waitFor();
    await a.goto("about:blank");
    await a.goto(host.url + "#link=" + users.localLink());
    await a
      .getByText("owner private")
      .first()
      .waitFor({ timeout: 6000, state: "attached" });
    assert.equal(a.url(), host.url);
    users.setEnabled(owner.id, other.id, false);
    await b.locator("#username").waitFor({ timeout: 6000 });
    assert.ok(!(await b.locator("body").innerText()).includes("guest private"));
  },
);

import { webAdmin } from "@hagent/interface-web";
import { accounting, userLimits } from "@hagent/accounting";
test(
  "Web management creates a user, edits and assigns a role and reports usage",
  { timeout: 35000 },
  async (t) => {
    const users = identity({ pepper: randomBytes(32) });
    await users.setup("owner", "example-owner");
    const ledger = accounting();
    const host = await serveWeb({
      auth: webAdmin(users, {
        canUse: (id) => users.allowed(id, "web.use"),
        ledger,
        costUnit: "円",
      }),
      agent() {
        throw Error();
      },
    });
    t.after(() => host.close());
    const browser = await chromium.launch(
      process.env.CHROME_PATH
        ? { executablePath: process.env.CHROME_PATH }
        : { channel: "chrome" },
    );
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const click = (name) =>
      page.getByRole("button", { name, exact: true }).click();
    await page.goto(host.url);
    await page.fill("#username", "owner");
    await page.fill("#password", "example-owner");
    await page.click("#login button");
    await page.click("#management");
    await click("＋ 利用者を追加");
    await page.getByLabel("ユーザー名").fill("alex");
    await page.getByLabel("初期パスワード").fill("example-password");
    await click("保存");
    await page.getByText("alex", { exact: true }).waitFor();
    await page.locator("nav").getByText("ロール").click();
    await click("＋ ロールを追加");
    await page.getByLabel("ロール名").fill("Member");
    await page.getByLabel("優先順位").fill("5");
    await page.getByLabel("チャットを利用").selectOption("allow");
    await page.getByLabel("要求回数").fill("10");
    await click("保存");
    await page.getByText("Member", { exact: true }).waitFor();
    await click("利用者");
    await page
      .locator("#workspace")
      .getByRole("button", { name: "ロール" })
      .click();
    await page.getByLabel("Member").check();
    await click("保存");
    await page.getByText("@everyone · Member").waitFor();
    const id = users.users().find((u) => u.name === "alex").id;
    assert.ok(users.allowed(id, "web.use"));
    assert.equal(users.allowance(id, "calls"), 10);
    ledger.begin(
      "model",
      userLimits({ userId: id, allowance: users.allowance }),
    );
    await page.setViewportSize({ width: 390, height: 780 });
    await click("利用統計");
    await page.getByLabel("Member").check();
    await page.locator("td").first().waitFor();
    assert.equal(await page.locator("td").first().innerText(), "alex");
    assert.equal(await page.locator(".tile strong").first().innerText(), "1");
    assert.equal(
      await page
        .locator(".tile")
        .last()
        .innerText()
        .then((s) => s.includes("未確定 1 件")),
      true,
    );
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
  },
);

test(
  "Web groups inherit live defaults and request overrides expire",
  { timeout: 30000 },
  async (t) => {
    const observed = [];
    const host = await serveWeb({
      workspace: {
        catalog: () => ({
          models: [
            { id: "a", name: "Alpha" },
            { id: "b", name: "Beta" },
          ],
          tools: [],
        }),
      },
      agent({ settings }) {
        observed.push(settings);
        return {
          model: "host",
          system: "host",
          provider: {
            capabilities: { streaming: false, tools: false },
            async generate({ model, system }) {
              return { text: model + " - " + system.replaceAll("\n", " ") };
            },
          },
        };
      },
    });
    t.after(() => host.close());
    const browser = await chromium.launch(
      process.env.CHROME_PATH
        ? { executablePath: process.env.CHROME_PATH }
        : { channel: "chrome" },
    );
    t.after(() => browser.close());
    const p = await browser.newPage();
    p.setDefaultTimeout(4500);
    p.on("pageerror", (e) => console.error(e));
    await p.goto(host.url);
    const click = (name) =>
      p.getByRole("button", { name, exact: true }).click();
    let depth = 0;
    for (const name of ["A", "B", "C", "D"]) {
      await click("＋ グループ");
      await p.getByLabel("名前").fill(name);
      assert.equal(await p.getByLabel("モデル").locator("option:checked").innerText(),
        depth ? "継承 (Beta)" : "継承 (Alpha)");
      if (!depth) await p.getByLabel("モデル").selectOption("b");
      await p.getByLabel("追加指示", { exact: true }).fill(name);
      await click("保存");
      await p.locator("#preferences").waitFor({ state: "hidden" });
      await p.locator(".folder").filter({ hasText: name }).click();
      depth++;
    }
    async function send(i, model) {
      await p.locator("footer textarea").fill("question " + i);
      await p.click("#send");
      await p.locator(".text").nth(i).waitFor();
      await p
        .locator(".text")
        .nth(i)
        .filter({ hasText: model + " - host A B C D" })
        .waitFor();
    }
    await send(0, "b");
    await click("モデル・実行設定");
    await p.getByLabel("モデル").selectOption("a");
    await click("適用");
    await send(1, "a");
    await send(2, "b");
    assert.equal(observed[0].groups.length, 4);
    await p.reload();
    await p.getByRole("button", { name: "D", exact: true }).waitFor();
    await click("会話設定");
    const inheritedModel = p.getByLabel("モデル").locator("option:checked");
    assert.equal(await inheritedModel.innerText(), "継承 (Beta)");
    await p.getByLabel("所属グループ").selectOption("");
    assert.equal(await inheritedModel.innerText(), "継承 (Alpha)");
    p.once("dialog", (d) => d.accept());
    await click("保存");
    await p.locator("#preferences").waitFor({ state: "hidden" });
    await p.locator("nav button").waitFor();
    await p.locator("footer textarea").fill("after move");
    await p.click("#send");
    await p.locator(".text").nth(3).filter({ hasText: "a - host" }).waitFor();
    assert.equal(observed[3].groups.length, 0);
    assert.equal(
      (await p.locator(".text").first().textContent()).replace(/\s+/g, " "),
      "b - host A B C D",
    );
  },
);
test(
  "pin effort across new chats, fork, return and clear from the browser",
  { timeout: 35000 },
  async (t) => {
    const log = [];
    const notes = new Map();
    const selectors = [];
    const chats = new Map();
    const host = await serveWeb({
      store: chats,
      memory: {
        store: notes,
        localOwnerId: "local",
        targets: () => [{ id: "home", name: "個人" }],
        authorize: (_, q) => q.operation === "create",
      },
      workspace: {
        catalog: () => ({
          extraction: { models: ["fast", "deep"], defaultModel: "fast" },
          models: [
            {
              name: "Chat",
              id: "chat",
              fields: {
                effort: {
                  name: "推論強度",
                  type: "select",
                  choices: ["low", "high"],
                  default: "high",
                  defaultLabel: "ON",
                },
              },
            },
          ],
          tools: [],
        }),
      },
      agent({ settings, temporary }) {
        selectors.push(settings.extraction);
        return {
          model: "chat",
          provider: {
            capabilities: { tools: false, streaming: false },
            async generate({ messages }) {
              const text = messages
                .filter((m) => m.role === "user")
                .map((m) => m.text)
                .join("/");
              log.push([settings.values.effort, text, temporary]);
              return { text: "reply " + text };
            },
          },
        };
      },
    });
    t.after(() => host.close());
    const b = await chromium.launch(
      process.env.CHROME_PATH
        ? { executablePath: process.env.CHROME_PATH }
        : { channel: "chrome" },
    );
    t.after(() => b.close());
    const p = await b.newPage();
    p.setDefaultTimeout(6000);
    await p.goto(host.url);
    const click = (name) =>
      p.getByRole("button", { name, exact: true }).click();
    async function send(prompt, expected) {
      await p.locator("footer textarea").fill(prompt);
      await p.click("#send");
      await p.getByText("reply " + expected, { exact: true }).waitFor();
    }
    await click("モデル・実行設定");
    await p.getByLabel("モデル").selectOption("chat");
    const hint = label => p.getByLabel(label).locator("option").first().textContent();
    assert.equal(await hint("推論強度"), "継承 (ON)");
    assert.equal(await hint("記憶の自動抽出"), "継承 (fast)");
    await p.getByLabel("記憶を利用").selectOption("false");
    assert.equal(await hint("記憶の自動抽出"), "継承 (無効)");
    await p.getByLabel("記憶を利用").selectOption("");
    assert.equal(await hint("記憶の自動抽出"), "継承 (fast)");
    await p.getByLabel("推論強度").selectOption("low");
    await p.getByLabel("記憶の自動抽出").selectOption("model:deep");
    await p.getByLabel("解除するまで維持（推論設定を含む）").check();
    await click("適用");
    await p.locator("#preferences").waitFor({ state: "hidden" });
    await send("A", "A");
    await click("モデル・実行設定");
    await p.getByText("推論強度 継承 (low)", { exact: true }).waitFor();
    await p.getByLabel("モデル").selectOption("chat");
    assert.equal(await hint("推論強度"), "継承 (low)");
    await p.click("#dismiss");
    const actions = p.locator(".status select").first();
    await actions.selectOption("prompt");
    const draft = p.getByLabel("新しい記憶");
    await draft.waitFor();
    assert.equal(await draft.inputValue(), "A");
    await p.locator("#memory-panel").getByText("閉じる").click();
    await actions.selectOption("answer");
    await draft.waitFor();
    assert.equal(await draft.inputValue(), "reply A");
    await click("記憶に保存");
    await p.getByText("保存先を選び、本文を入力してください。").waitFor();
    assert.equal(notes.size, 0);
    await draft.fill("edited");
    await p.getByLabel("保存先").selectOption("home");
    await click("記憶に保存");
    await p.getByText("記憶に保存しました。").waitFor();
    await p.locator("#memory-panel").getByText("閉じる").click();
    assert.equal(notes.size, 1);
    const [note] = notes.values();
    assert.equal(note.text, "edited");
    assert.equal(note.ownerId, "local");
    assert.equal(note.conversationId, chats.keys().next().value);
    await p.click("#new");
    await send("B", "B");
    await p.reload();
    await p.locator(".status select").first().selectOption("side");
    await p.getByText("サイドチャット", { exact: true }).waitFor();
    await send("C", "B/C");
    assert.deepEqual(selectors, ["deep", "fast", false]);
    await actions.waitFor();
    assert.equal(await p.locator('.status option[value="answer"]').count(), 0);
    await click("← 元の会話へ");
    await send("D", "B/D");
    await click("Chat · low · 維持を解除");
    await p.getByText("Chat · low · 維持を解除").waitFor({ state: "hidden" });
    await p.locator(".status select").first().selectOption("branch");
    await p.getByText("分岐 · B", { exact: true }).waitFor();
    await send("E", "B/E");
    p.once("dialog", (d) => d.accept());
    await click("履歴をクリア");
    await p.locator("#timeline > details").first().waitFor();
    await send("F", "F");
    assert.deepEqual(log, [
      ["low", "A", false],
      ["low", "B", false],
      ["low", "B/C", true],
      ["low", "B/D", false],
      ["high", "B/E", false],
      ["high", "F", false],
    ]);
  },
);

import { accountLinks } from "@hagent/identity";
import { instructions, workspace } from "@hagent/instructions";
test(
  "Web issues a Discord code and refreshes shared instructions",
  { timeout: 30000 },
  async (t) => {
    const users = identity({ pepper: randomBytes(32) });
    const owner = await users.setup("owner", "example-owner");
    const links = accountLinks(users, "discord", () => true);
    const shared = workspace({
      catalog: () => ({ models: [{ id: "demo", name: "Demo" }], tools: [] }),
    });
    const items = instructions("thread");
    const host = await serveWeb({
      workspace: shared,
      auth: webAdmin(users, { canUse: () => true }),
      discord: {
        links,
        targets: async () => [{ id: "thread", name: "テスト" }],
        open: async () => items,
      },
      agent() {
        throw Error();
      },
    });
    t.after(() => host.close());
    t.after(() => links.close());
    const b = await chromium.launch(
      process.env.CHROME_PATH
        ? { executablePath: process.env.CHROME_PATH }
        : { channel: "chrome" },
    );
    t.after(() => b.close());
    const p = await b.newPage();
    p.setDefaultTimeout(6000);
    await p.goto(host.url);
    await p.fill("#username", "owner");
    await p.fill("#password", "example-owner");
    await p.click("#login button");
    await p.click("#discord");
    await p.getByLabel("自分の Discord ユーザー ID").fill("1234");
    await p.getByText("確認コードを発行").click();
    await p.getByText(/account link code:/).waitFor();
    const code = (await p.locator("#connections pre").textContent()).split(
      "code:",
    )[1];
    links.redeem("1234", code);
    assert.equal(users.resolve("discord", "1234").id, owner.id);
    await p.getByText("指示を表示").click();
    await p.getByLabel("指示の本文").fill("brief");
    await p.getByText("指示を追加", { exact: true }).click();
    await p.locator("#connections").getByText("無効化").waitFor();
    assert.equal(items.list()[0].text, "brief");
    await p.locator("#connections").getByText("閉じる").click();
    shared.personal(owner.id).add("style", { title: "personal item" });
    await p.getByRole("button", { name: "設定", exact: true }).click();
    await p.getByText("personal item", { exact: true }).waitFor();
  },
);

test(
  "Local memory editor manages individual notes across scopes",
  { timeout: 30000 },
  async (t) => {
    const store = new Map();
    const host = await serveWeb({
      agent() {
        throw Error();
      },
      memory: {
        store,
        localOwnerId: "local",
        targets: () => [
          { id: "home", name: "個人" },
          { id: "work", name: "仕事" },
        ],
        authorize: () => true,
      },
    });
    t.after(() => host.close());
    const b = await chromium.launch(
      process.env.CHROME_PATH
        ? { executablePath: process.env.CHROME_PATH }
        : { channel: "chrome" },
    );
    t.after(() => b.close());
    const p = await b.newPage();
    p.setDefaultTimeout(4500);
    const discarded = [];
    p.on("dialog", (d) => {
      if (d.message().includes("保存していない")) {
        discarded.push(d.message());
        return d.dismiss();
      }
      return d.accept();
    });
    await p.goto(host.url);
    await p.waitForSelector("#memories");
    await p.fill("main textarea", "/memory");
    await p.click("#send");
    const panel = p.locator("#memory-panel");
    const click = (name) =>
      panel.getByRole("button", { name, exact: true }).click();
    await panel.getByLabel("新しい記憶").fill("First");
    await click("記憶を追加");
    const note = panel.getByLabel("記憶の本文");
    await note.fill("Second");
    await panel.getByLabel("保存先").selectOption("work");
    assert.equal(await panel.getByLabel("保存先").inputValue(), "home");
    await click("検索・再読込");
    await p.keyboard.press("Escape");
    await click("閉じる");
    await panel.getByLabel("新しい記憶").fill("Another");
    await click("記憶を追加");
    assert.equal(await note.inputValue(), "Second");
    assert.equal(store.size, 1);
    assert.equal(discarded.length, 5);
    await panel.getByLabel("新しい記憶").fill("");
    await click("変更を保存");
    await click("無効化");
    await panel.getByText(/^無効 ·/).waitFor();
    assert.equal(await note.isDisabled(), true);
    await click("有効化");
    await panel.getByText(/^有効 ·/).waitFor();
    await panel.getByLabel("記憶を検索").fill("first");
    await click("検索・再読込");
    await panel.getByText("0 件").waitFor();
    await panel.getByLabel("記憶を検索").fill("SECOND");
    await click("検索・再読込");
    await click("移動");
    await panel.getByText("0 件").waitFor();
    await panel.getByLabel("保存先").selectOption("work");
    await note.waitFor();
    assert.equal(await note.inputValue(), "Second");
    await click("削除");
    await panel.getByText("0 件").waitFor();
    assert.equal(store.size, 0);
  },
);

test("Slash commands, estimates and a side question during the first answer", async (t) => {
  const gate = Promise.withResolvers(),
    seen = [],
    errors = [];
  const host = await serveWeb({
    context: () => ({
      model: "offline",
      revision: "1",
      budget: 100,
      draftBytesPerToken: 1,
      overhead: 10,
      count: (ms) => ms.reduce((n, m) => n + m.text.length, 0),
    }),
    commands: {
      hello: {
        description: "Hello",
        allowed: () => true,
        run: ({ args }) => "Hello " + args,
      },
    },
    agent: ({ temporary }) => ({
      model: "offline",
      provider: {
        capabilities: { tools: false, streaming: true },
        async generate({ messages, onText }) {
          seen.push(messages.at(-1).text);
          if (!temporary && seen.length === 1) {
            onText("unfinished");
            await gate.promise;
          }
          return { text: temporary ? "side result" : "main result" };
        },
      },
    }),
  });
  const browser = await chromium.launch(
    process.env.CHROME_PATH
      ? { executablePath: process.env.CHROME_PATH }
      : { channel: "chrome" },
  );
  t.after(async () => {
    gate.resolve();
    await browser.close();
    await host.close();
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  page.on("pageerror", (e) => errors.push(e));
  await page.goto(host.url);
  await page.getByText("接続済み").waitFor();
  const field = page.getByLabel("指示", { exact: true });
  const send = async (text) => {
    await field.fill(text);
    await page.locator("#send").click();
  };
  await field.fill("abcd");
  await page.getByText("14%", { exact: true }).waitFor();
  await send("main request");
  await page.getByText("unfinished").waitFor();
  await field.fill("/bt");
  await field.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  assert.equal(await field.inputValue(), "/bt");
  await field.press("Enter");
  assert.equal(await field.inputValue(), "/btw ");
  await send("/btw why");
  await page.locator("#side-panel").getByText("side result").waitFor();
  assert.match(seen[1], /main request/);
  assert.doesNotMatch(seen[1], /unfinished/);
  await page.locator("#side-panel").getByText("閉じる").click();
  await send("/hello world");
  await page.getByText("Hello world").waitFor();
  await page.locator("#command-panel button").first().click();
  assert.equal(seen.length, 2);
  gate.resolve();
  await page.locator("#timeline").getByText("main result").waitFor();
  await field.fill("/tmp/example");
  await page.getByText("本文として送信").click();
  await page.locator("#timeline").getByText("/tmp/example").waitFor();
  assert.equal(seen.at(-1), "/tmp/example");
  assert.deepEqual(errors, []);
});

test("Mobile context, compaction and confirmed schedules", async (t) => {
  const store = new Map(),
    scheduled = new Map(),
    errors = [];
  const host = await serveWeb({
    store,
    context: () => ({
      model: "test",
      revision: "demo",
      overhead: 5,
      budget: 512,
      count: (ms) => ms.reduce((n, m) => n + m.text.length, 0),
      compact: {
        label: "offline",
        keep: 0,
        auto: { enabled: false, start: 0.8, target: 0.4 },
        async summarize() {
          return "short";
        },
      },
    }),
    schedules: {
      store: scheduled,
      allowed: () => ({ notify: "local" }),
      parse: async (_, text) => ({ text, at: Date.now() + 3600000 }),
      execute() {},
    },
    agent: () => ({
      model: "test",
      provider: {
        capabilities: { streaming: false, tools: false },
        async generate() {
          return { text: "completed answer" };
        },
      },
    }),
  });
  const browser = await chromium.launch(
    process.env.CHROME_PATH
      ? { executablePath: process.env.CHROME_PATH }
      : { channel: "chrome" },
  );
  t.after(async () => {
    await browser.close();
    await host.close();
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  page.on("pageerror", (e) => errors.push(e));
  await page.goto(host.url);
  await page.getByText("接続済み").waitFor();
  const field = page.getByLabel("指示", { exact: true });
  const send = async (text) => {
    await field.fill(text);
    await page.locator("#send").click();
  };
  const original = "long ".repeat(30) + "original";
  await send(original);
  await page.getByText("completed answer").waitFor();
  await page.locator("#context-window").evaluate(node => delete node.dataset.compact);
  await send("/compact");
  const panel = page.locator("#command-panel");
  await panel.locator("select").selectOption("true");
  await panel.getByText("今すぐ圧縮").click();
  await panel.getByText(/→/).waitFor();
  const chat = [...store.values()][0];
  assert.equal(chat.autoCompact, true);
  assert.equal(chat.summary.text, "short");
  assert.equal(chat.history[0].text, original);
  await panel.getByText("閉じる").click();
  await send("/schedule ping");
  await panel.getByText("確認へ").waitFor();
  assert.equal(scheduled.size, 0);
  page.once("dialog", (d) => d.accept());
  await panel.getByText("確認へ").click();
  await panel.getByText("一時停止").waitFor();
  assert.equal(scheduled.size, 1);
  assert.equal(store.size, 1);
  assert.equal(
    await page.evaluate(() => document.body.scrollWidth <= innerWidth),
    true,
  );
  assert.deepEqual(errors, []);
});

test("Usage disclosure, sharing settings and cross-chat navigation", async (t) => {
  const { accounting, usageReport, userLimits } =
    await import("@hagent/accounting");
  const { webHistory } = await import("@hagent/interface-web");
  const ledger = accounting(),
    errors = [];
  const host = await serveWeb({
    usage: {
      localOwnerId: "local",
      report: usageReport(ledger, {
        timezone: "Asia/Tokyo",
        pointUnit: "pt",
        costUnit: "hidden unit",
      }),
      disclosure: () => ({ fields: ["calls", "points"], axes: ["purpose"] }),
    },
    sharing: {
      localOwnerId: "local",
      limit: 5,
      characters: 80,
      context: (_, __, groups) => webHistory(groups),
    },
    agent: () => ({
      model: "secret model",
      provider: ledger.wrap(
        {
          capabilities: { tools: false, streaming: false },
          async generate() {
            return { text: "ok!" };
          },
        },
        {
          limits: userLimits({ userId: "local", allowance: () => undefined }),
          points: () => 8,
          tags: { purpose: "reply" },
        },
      ),
    }),
  });
  const browser = await chromium.launch(
    process.env.CHROME_PATH
      ? { executablePath: process.env.CHROME_PATH }
      : { channel: "chrome" },
  );
  t.after(async () => {
    await browser.close();
    await host.close();
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  page.on("pageerror", (e) => errors.push(e));
  await page.goto(host.url);
  await page.getByText("接続済み").waitFor();
  const send = async (text) => {
    await page.getByLabel("指示", { exact: true }).fill(text);
    await page.locator("#send").click();
  };
  await send("blueberry");
  await page.locator("#timeline").getByText("ok!").waitFor();
  const panel = page.locator("#command-panel");
  await send("/usage");
  await panel.getByText("8", { exact: true }).waitFor();
  assert.doesNotMatch(await panel.innerText(), /secret model|hidden unit|原価/);
  await panel.getByLabel("内訳").selectOption("purpose");
  await panel.getByText("reply").click();
  await panel.getByText("閉じる").click();
  await page.locator("#new").click();
  await send("/find blue");
  await panel.locator(".hits button").first().click();
  await page.locator("#timeline").getByText("blueberry").waitFor();
  await page.locator("#sharing").click();
  await panel.getByLabel("本人が探す").uncheck();
  await panel.getByText("保存", { exact: true }).click();
  await panel.getByText("保存しました").waitFor();
  await panel.getByText("閉じる").click();
  await send("/find blue");
  await panel.getByText("一致する記録がありません。").waitFor();
  assert.deepEqual(errors, []);
});

test("Administrator report uses a separate disclosure policy and monthly breakdown", async (t) => {
  const { usageReport, userLimits } = await import("@hagent/accounting");
  const users = identity({ pepper: randomBytes(32) });
  const owner = await users.setup("owner", "example-owner");
  const ledger = accounting();
  const id = ledger.begin(
    "private",
    userLimits({ userId: owner.id, allowance: () => undefined }),
    { purpose: "compact" },
  );
  ledger.finish(id, "completed", { cost: 9, points: 10 });
  const reports = {
    report: usageReport(ledger, { timezone: "UTC", costUnit: "unit" }),
    disclosure: (_, mode) =>
      mode === "admin" ? { fields: ["cost"], axes: ["purpose"] } : undefined,
  };
  const host = await serveWeb({
    usage: reports,
    auth: webAdmin(users, { canUse: () => true, reports }),
    agent() {
      throw Error();
    },
  });
  const b = await chromium.launch(
    process.env.CHROME_PATH
      ? { executablePath: process.env.CHROME_PATH }
      : { channel: "chrome" },
  );
  t.after(async () => {
    await b.close();
    await host.close();
  });
  const p = await b.newPage();
  p.setDefaultTimeout(5000);
  await p.goto(host.url);
  await p.fill("#username", "owner");
  await p.fill("#password", "example-owner");
  await p.click("#login button");
  await p.locator("#management").waitFor();
  assert.equal(await p.locator("#usage").isVisible(), false);
  await p.click("#management");
  await p.getByRole("button", { name: "利用統計", exact: true }).click();
  await p.locator(".usage-cards").getByText("9", { exact: true }).waitFor();
  await p.getByLabel("内訳").selectOption("purpose");
  await p.getByText("compact", { exact: true }).waitFor();
  assert.doesNotMatch(
    await p.locator("#workspace").innerText(),
    /消費ポイント|private/,
  );
});

test("settings console saves an override and restores inheritance",async t=>{
  const {settingsConsole}=await import("@hagent/config");
  const state={revision:0,values:{private:"secret"},inherited:{title:"default"}};
  const server=await settingsConsole({keys:["title"],read:()=>state,write({revision,changes}){
    assert.equal(state.revision,revision);
    if(changes.title===null)delete state.values.title;
    else state.values.title=changes.title;
    return {revision:++state.revision};
  }});
  t.after(()=>server.close());
  const browser=await chromium.launch(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:"chrome"});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.goto(server.url);
  const field=page.getByLabel("title"), override=page.getByRole("checkbox");
  assert.equal(await field.inputValue(),"default");
  assert.equal(new URL(page.url()).hash,"");
  await override.check();
  await field.fill("custom");
  await page.getByRole("button").click();
  await page.getByText("保存版 1").waitFor();
  assert.equal(state.values.title,"custom");
  await override.uncheck();
  await page.getByRole("button").click();
  await page.getByText("保存版 2").waitFor();
  assert.equal(await field.inputValue(),"default");
  assert.deepEqual(state.values,{private:"secret"});
});

test("composer menu, context estimate, attachment and manual rename during first reply", async t => {
  const gate = Promise.withResolvers();
  let prompt, calls = 0;
  const host = await serveWeb({
    context: () => ({ revision: "1", model: "model", budget: 512000, overhead: 19100, count: () => 391600 }),
    autoTitle: () => { calls++; return "automatic"; },
    agent: ctx => {
      prompt = ctx.prompt;
      return { model: "model", provider: {
        capabilities: { tools: true, streaming: false },
        async generate() { await gate.promise; return { text: "complete reply" }; },
      }};
    },
  });
  t.after(() => { gate.resolve(); return host.close(); });
  const browser = await chromium.launch(process.env.CHROME_PATH
    ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(6000);
  await page.goto(host.url);
  await page.click("#context-window canvas");
  const panel = page.locator("#command-panel");
  await panel.getByText("80% used - 410.7K of 512K tokens").waitFor();
  await panel.getByText("101.3K").waitFor();
  await panel.getByText("閉じる").click();
  await page.click("#plus");
  await page.click("#add-btw");
  const field = page.locator("main textarea");
  assert.equal(await field.inputValue(), "/btw ");
  for (const [cmd, title] of [["/temp","一時チャット"],["/new","新しい会話"]]) {
    await field.fill(cmd);
    await page.click("#send");
    await page.locator("#title").filter({hasText:title}).waitFor();
    assert.equal(await field.inputValue(), "");
  }
  await field.fill("読んで");
  await page.click("#plus");
  const file = page.waitForEvent("filechooser");
  await page.click("#add-text");
  await (await file).setFiles({ name: "sample.md", mimeType: "text/plain", buffer: Buffer.from("添付内容") });
  await page.click("#send");
  await page.click("#rename");
  await panel.getByLabel("新しいタイトル").fill("手動タイトル");
  await panel.getByText("保存", { exact: true }).click();
  await page.locator("#title").filter({hasText:"手動タイトル"}).waitFor();
  gate.resolve();
  await page.getByText("complete reply").waitFor();
  assert.match(prompt, /添付内容/);
  assert.equal(calls, 0);
  assert.equal(await page.locator("#title").textContent(), "手動タイトル");
});

test("assistant Markdown stays local and readable during streaming and replay", async t => {
  const gate = Promise.withResolvers();
  const prefix = "| Tool | Purpose |\n| :--- | ---: |\n| **Find** | `lookup` |\n";
  const suffix = "\n[unsafe](javascript:alert(1)) ![alt](https://example.invalid/pixel)\n\n" +
    "<img src=x onerror=alert(1)>\n\n```js\nconst a = 1 < 2;\n```";
  const host = await serveWeb({
    agent: () => ({
      model: "offline",
      provider: {
        capabilities: { streaming: true, tools: false },
        async generate({ onText }) {
          onText(prefix);
          await gate.promise;
          onText(suffix);
          return { text: prefix + suffix };
        },
      },
    }),
  });
  const browser = await chromium.launch(process.env.CHROME_PATH
    ? {executablePath: process.env.CHROME_PATH} : {channel: "chrome"});
  t.after(async () => { gate.resolve(); await browser.close(); await host.close(); });
  const page = await browser.newPage({ viewport: { width: 375, height: 750 } });
  page.setDefaultTimeout(6500);
  await page.goto(host.url);
  await page.getByText("接続済み").waitFor();
  await page.locator("footer textarea").fill("**plain**");
  await page.click("#send");
  await page.locator(".text td strong").waitFor();
  assert.equal(await page.locator(".text td code").innerText(), "lookup");
  gate.resolve();
  await page.locator(".text pre code").waitFor();
  await page.reload();
  await page.locator(".text pre code").waitFor();
  assert.equal(await page.locator(".text img, .text a, .prompt strong").count(), 0);
  assert.equal(await page.locator(".text table").count(), 1);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test("a limited task resumes with explicit notes once, without replaying dispatched tools", async t => {
  let calls = 0, requests = 0;
  const host = await serveWeb({
    turnLimits: () => ({ maxRequests: 1 }),
    agent: ctx => ({
      model: "offline",
      tools: [{name:"once",description:"fixture",parameters:{type:"object",properties:{}},
        execute(){calls++;return "saved-value";}}],
      provider: { capabilities: { streaming: true, tools: true },
        async generate({messages,tools}) {
          const input = JSON.stringify(messages);
          if (!requests++) {
            ctx.onReasoning("prior-notes");
            return {text:"",calls:[{name:"once",id:"a",args:{}}]};
          }
          if (requests === 2) {
            assert.match(input,/initial-request/);
            assert.match(input,/prior-notes/);
            assert.match(input,/saved-value/);
            assert.ok(!tools.some(x=>x.name==="once"));
            return {text:"continued-answer"};
          }
          assert.doesNotMatch(input,/prior-notes/);
          return {text:"separate-answer"};
        }
      }
    })
  });
  const browser = await chromium.launch(process.env.CHROME_PATH
    ? {executablePath: process.env.CHROME_PATH} : {channel: "chrome"});
  t.after(async()=>{await browser.close();await host.close();});
  const page=await browser.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(host.url);
  await page.getByText("接続済み").waitFor();
  await page.locator("footer textarea").fill("initial-request");
  await page.click("#send");
  await page.getByText(/上限到達 · モデル呼び出し回数/).waitFor();
  await page.reload();
  await page.getByLabel(/表示済みの思考/).check();
  await page.getByRole("button",{name:"続きから再開"}).click();
  await page.getByText("continued-answer").waitFor();
  await page.locator("footer textarea").fill("new-question");
  await page.click("#send");
  await page.getByText("separate-answer").waitFor();
  assert.equal(calls,1);
});

test("output rate switches from characters to provider token counts and survives reload",async t=>{
  const gate=Promise.withResolvers();
  const host=await serveWeb({agent:ctx=>({model:"demo",provider:{
    capabilities:{streaming:true,tools:false},
    async generate({onUsage,onText}){
      ctx.onReasoning("start");
      await new Promise(resolve=>setTimeout(resolve,550));
      ctx.onReasoning("progress");
      await gate.promise;
      onText("final answer");
      onUsage({outputTokens:42});
      return {text:"final answer"};
    }
  }})});
  const browser=await chromium.launch(process.env.CHROME_PATH
    ? {executablePath:process.env.CHROME_PATH}:{channel:"chrome"});
  t.after(async()=>{gate.resolve();await browser.close();await host.close();});
  const p=await browser.newPage();
  p.setDefaultTimeout(7000);
  await p.goto(host.url);
  await p.getByText("接続済み").waitFor();
  await p.locator("footer textarea").fill("speed");
  await p.click("#send");
  const rate=p.locator("#timeline .rate.latest");
  await rate.filter({hasText:"文字/秒"}).waitFor();
  gate.resolve();
  await p.getByText("final answer").waitFor();
  await rate.filter({hasText:/42 tk · [\d.]+ tk\/s/}).waitFor();
  const value=await rate.textContent();
  await p.reload();
  await rate.waitFor();
  assert.equal(await rate.textContent(),value);
});
