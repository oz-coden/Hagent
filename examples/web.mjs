// Offline demonstration for a trusted POSIX development host.
import { serveWeb } from "@hargeness/interface-web";
import { shell } from "@hargeness/tool-shell";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

const cwd = await mkdtemp(join(tmpdir(), "hargeness-web-"));
const terminal = shell({ cwd, env: { PATH: process.env.PATH } });
const host = await serveWeb({
  onError: console.error,
  agent({ publish, taskId }) {
    return {
      model: "local-demo",
      tools: [terminal],
      provider: {
        capabilities: { streaming: true, tools: true },
        async generate({ messages, onText, signal }) {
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
