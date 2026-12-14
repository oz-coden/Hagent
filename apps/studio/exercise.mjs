import { setTimeout as wait } from "node:timers/promises";
import { demo } from "../development/demo.mjs";

// Deterministic, offline exercise. Each step consumes actual Tool results.
export const exercise = {
  id: "exercise",
  features: () => ({ ...demo.features(), inputs: ["text", "reference"] }),
  async request(q, io) {
    const last = q.messages.findLastIndex((x) => x.role === "user");
    const prompt = q.messages[last].content[0].text.trim();
    const responses = q.messages
      .slice(last + 1)
      .filter((x) => x.role === "tool");
    const evidence = {
      charge: "reported",
      usage: {
        input: 100,
        output: 20,
        cached: null,
        reasoning: null,
        cost: null,
      },
    };
    const say = (text) => ({
      kind: "turn",
      finish: "stop",
      content: [{ kind: "text", text }],
      calls: [],
      evidence,
    });
    const step = responses.length + 1;
    const call = (name, x) => ({
      kind: "turn",
      finish: "calls",
      content: [],
      calls: [{ id: "op" + step, name, argumentsJson: JSON.stringify(x) }],
      evidence,
    });
    const git = (action, value = "") => call("git", { action, value, step });
    const run = (profile) => call("command", { profile, args: [], step });
    const has = (name) => q.tools.some((t) => t.name === name);
    if (
      responses.some((x) => x.status !== "ok" || JSON.parse(x.body).exit !== 0)
    )
      return say("操作が完了しませんでした。実行記録を確認してください。");
    if (prompt === "/wait") {
      io.delta("処理中…");
      await wait(3500, undefined, { signal: io.signal });
      return say("待機が完了しました。");
    }
    if (prompt === "/recall")
      return say(
        "直前の依頼　" + (q.messages[last - 2]?.content[0]?.text ?? "なし"),
      );
    if (prompt === "/prepare") {
      if (step === 1) return git("branch", "work/empty");
      if (step === 2) return call("read", { path: "sum.mjs", offset: 0 });
      if (step === 3) {
        const source = JSON.parse(JSON.parse(responses.at(-1).body).output);
        if (!source.text.includes("=> a + b);"))
          return say("サンプルと一致しません。");
        return call("edit", {
          action: "replace",
          path: "sum.mjs",
          expected: source.digest,
          find: "=> a + b);",
          text: "=> a + b, zero);",
        });
      }
      if (has("command") && step === 4) return run("install");
      if (has("command") && step === 5) return run("build");
      return say(
        has("command")
          ? "空入力を修正し、依存を導入してビルドしました。"
          : "空入力を修正しました。",
      );
    }
    if (prompt === "/verify") {
      if (has("command") && step === 1) return run("test");
      if (step === (has("command") ? 2 : 1))
        return git("commit", "Handle empty input");
      return say(
        has("command")
          ? "テスト合格。変更をコミットしました。"
          : "変更をコミットしました。",
      );
    }
    if (prompt === "/publish") {
      if (step === 1) return git("push");
      if (step === 2) return git("fetch");
      return say("作業ブランチを送信し、リモートの参照を取得しました。");
    }
    if (prompt === "/status") {
      if (step === 1)
        return call("inspect_project", { view: "status", offset: 0 });
      return say(JSON.parse(responses[0].body).output);
    }
    return say(
      "合成デモです。/prepare → /verify の順で試してください。/status、/wait、/recall も使用できます。",
    );
  },
};
