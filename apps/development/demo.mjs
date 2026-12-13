// A deterministic exercise for the bundled sample. Every step consumes
// the previous tool result, including the actual build and test exit codes.
export const demo = {
  id: "exercise",
  features: () => ({
    inputs: ["text"],
    tools: true,
    multiple: false,
    stream: true,
    choice: ["auto", "none"],
    options: [],
    retention: [],
    continuation: "replay",
  }),
  async request(q) {
    const evidence = {
      charge: "none",
      proof: "local",
      usage: {
        input: 10,
        output: 2,
        cached: null,
        reasoning: null,
        cost: null,
      },
    };
    const last = q.messages.findLastIndex((x) => x.role === "user");
    const results = q.messages.slice(last + 1).filter((x) => x.role === "tool");
    const call = (name, x) => ({
      kind: "turn",
      finish: "calls",
      calls: [
        {
          name,
          id: "step-" + results.length,
          argumentsJson: JSON.stringify(x),
        },
      ],
      content: [],
      evidence,
    });
    const say = (text) => ({
      kind: "turn",
      finish: "stop",
      calls: [],
      content: [{ kind: "text", text }],
      evidence,
    });
    if (!/空入力|empty/i.test(q.messages[last].content[0].text))
      return say("デモでは「空入力の不具合を修正」と依頼してください。");
    if (!results.length) return call("inspect_workspace", {});
    if (results.at(-1).status !== "ok")
      return say(
        "操作を完了できませんでした。承認と対象ファイルを確認してください。",
      );
    const [info, source, ...steps] = results.map((x) => JSON.parse(x.body));
    if (!source) return call("read_file", { path: "sum.mjs", offset: 0 });
    const shell =
      info.commands.includes("test") && info.commands.includes("build");
    const [fail, edit, build, test, patch] = shell
      ? steps
      : [null, steps[0], null, null, steps[1]];
    if (shell && !fail)
      return call("shell", { revision: info.revision, command: "test" });
    if (shell && fail.exit === 0) return say("テストは既に成功しています。");
    const before = "values.reduce((a, b) => a + b)";
    if (!edit) {
      if (!source.text.includes(before))
        return say("デモの対象と一致しません。");
      return call("edit_file", {
        path: "sum.mjs",
        digest: source.digest,
        before,
        after: "values.reduce((a, b) => a + b, 0)",
      });
    }
    if (shell && !build)
      return call("shell", { command: "build", revision: edit.revision });
    if (shell && build.exit !== 0) return say("ビルド失敗");
    if (shell && !test)
      return call("shell", { command: "test", revision: edit.revision });
    if (shell && test.exit !== 0) return say("テスト失敗");
    if (!patch) return call("git_diff", { offset: 0 });
    if (!patch.diff?.includes("+export")) return say("差分がありません。");
    return say(
      "sum.mjs の集計に初期値 0 を追加しました。" +
        (shell
          ? "修正前はテスト失敗。修正後はビルド・テスト成功。"
          : "コマンド未設定のためテスト未実行。"),
    );
  },
};
