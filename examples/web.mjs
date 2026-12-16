// Offline demonstration for a trusted POSIX development host.
import { serveWeb } from "@hagent/interface-web";
import { shell } from "@hagent/tool-shell";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

const cwd = await mkdtemp(join(tmpdir(), "hagent-web-"));
const terminal = shell({ cwd, env: { PATH: process.env.PATH } });
const host = await serveWeb({
  onError: console.error,
  context: () => ({
    model: "local-demo",
    revision: "demo",
    budget: 4096,
    overhead: 280,
    draftBytesPerToken: 3,
    count: (messages) =>
      Math.ceil(Buffer.byteLength(JSON.stringify(messages)) / 3),
    search: { limit: 5, characters: 500 },
    compact: {
      label: "オフラインデモ · 各発言の冒頭を抜粋（無料）",
      keep: 1,
      auto: { enabled: true, start: 0.8, target: 0.4 },
      async summarize(messages) {
        return messages
          .filter((m) => m.role !== "tool")
          .map((m) => m.text.slice(0, 40))
          .join("\n");
      },
    },
  }),
  schedules: {
    allowed: () => ({ notify: "ホストの端末に表示 · 無料" }),
    execute: ({ text }) => console.log("予約通知", JSON.stringify(text)),
  },
  agent({ publish, taskId, temporary }) {
    return {
      model: "local-demo",
      tools: [terminal],
      provider: {
        capabilities: { streaming: true, tools: true },
        async generate({ messages, onText, signal }) {
          if (temporary)
            return {
              text: "一時チャットのデモです。ファイル操作は行いません。",
            };
          const previous = messages.at(-1);
          const file = taskId + ".mjs";
          if (previous.role === "user") {
            const followup = messages.length > 1;
            const code = followup
              ? "export const square = n => n ** 2;"
              : "export const double = n => n * 2;";
            const test = followup ? "square(4) === 16" : "double(4) === 8";
            onText("サンプル関数を作成し、");
            await delay(700, undefined, { signal });
            onText("Node.js でテストします。");
            return {
              text: "サンプル関数を作成し、Node.js でテストします。",
              calls: [
                {
                  name: "shell",
                  id: taskId,
                  args: {
                    command: `printf '%s\\n' '${code}' > ${file} && node --input-type=module -e "import * as m from './${file}'; if (!(m.${test})) process.exit(1); console.log('PASS')"`,
                  },
                },
              ],
            };
          }
          if (JSON.parse(previous.text).code !== 0)
            return { text: "テストに失敗しました。" };
          publish("sample.mjs", await readFile(join(cwd, file)));
          return { text: "テストが通りました。sample.mjs を確認できます。" };
        },
      },
    };
  },
});
console.log("デモ専用のリンク（共有禁止）", host.url);
console.log("サンプルの保存先", cwd);
process.once("SIGINT", async () => {
  await host.close();
});
