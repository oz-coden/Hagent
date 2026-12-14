const el = (id) => document.getElementById(id);
function node(tag, text, cls) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  n.textContent = text;
  return n;
}
function button(label, fn) {
  const b = node("button", label, "ghost");
  b.onclick = () => Promise.resolve().then(fn).catch(warn);
  return b;
}
let token = "",
  projects = [],
  project,
  thread,
  version = 0,
  timer,
  data,
  older = [],
  last = "",
  sending = false;
const money = (n) => "$" + (n / 1e6).toFixed(6);
function warn(e) {
  el("notice").hidden = !e;
  el("notice").textContent = e?.message ?? "";
}
async function api(action, params = {}) {
  const res = await fetch("/api", {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify({ action, project: project?.id, thread, ...params }),
    signal: AbortSignal.timeout(15000),
  });
  const json = await res.json();
  if (!res.ok) throw Error(json.error);
  return json;
}
function show(title, text) {
  el("title").textContent = title;
  el("detail").textContent = text;
  el("panel").showModal();
}
el("dismiss").onclick = () => el("panel").close();
el("logout").onclick = () => location.reload();
el("usage").onclick = () => {
  const { usage: u, money: m, git } = data;
  show(
    "プロジェクトの利用状況",
    [
      "今月の設定単価による見積もり（UTC）",
      "使用 " + money(m.spent) + "　予約 " + money(m.reserved),
      "残り " + money(m.remaining) + " / " + money(m.limit),
      "1依頼の上限 " + money(project.runMicros),
      "",
      "入力 " + u.input + "　出力 " + u.output + "　予約 " + u.held + " tokens",
      "月間残り " + u.remaining + " / " + u.limit,
      "試行 " + u.attempts + "　照合待ち " + u.pending,
      ...project.models.map(
        (x) =>
          x.id +
          "　入力 " +
          money(x.inputPerK) +
          " / 出力 " +
          money(x.outputPerK) +
          "（千トークンあたり）",
      ),
      "デモの金額は仮想値です。外部サービスの請求額は別途確認してください。",
      "",
      git
        ? git.branch +
          "　" +
          git.head +
          "\n" +
          (git.changes || "未コミットの変更なし")
        : "実行中",
      "許可されたコマンド　" +
        project.commands.map((x) => x.id + " (" + x.network + ")").join(", "),
      "出力の維持　" + project.persist.join(", "),
      "Git送信　" + (project.push ? "許可" : "無効"),
      "新規作成　" + project.createUnder.join(", "),
      "初期ファイル　" + project.allow.join(", "),
    ].join("\n"),
  );
};
function policy() {
  const m = project.models[el("route").selectedIndex];
  el("policy").textContent =
    (m.api === "demo"
      ? "合成デモ · 仮想料金"
      : "従量課金 · 履歴・ソース・実行出力を OpenAI に送信") +
    (project.commands.some((x) => x.network === "bridge")
      ? " · 外部通信あり"
      : "") +
    (project.push ? " · Git送信可" : "") +
    " · Ctrl + Enter で送信";
}
el("route").onchange = policy;
function article(row) {
  const n = document.createElement("article");
  n.dataset.status = row.status;
  const p = node("p", row.prompt, "question");
  n.append(
    p,
    node(
      "strong",
      row.route + "　" + row.status + (row.code ? " / " + row.code : ""),
    ),
  );
  if (row.text || row.preview) n.append(node("p", row.text || row.preview));
  if (row.progress) n.append(node("pre", row.progress.slice(-5).join(" → ")));
  n.append(
    node(
      "time",
      new Date(row.acceptedMs).toLocaleString() +
        "　" +
        money(row.money.spent) +
        "　操作 " +
        row.completedOps +
        " 件",
    ),
  );
  const params = { intent: row.intent, thread: row.thread };
  n.append(
    button("実行記録", async () => {
      const item = await api("detail", params);
      show(
        "実行記録",
        [
          "Run " + item.run,
          "履歴指定 " + row.contextTurns + " 往復",
          ...item.operationDetails.map((x) =>
            [
              x.state === "started" && item.status === "running"
                ? "実行中"
                : "未確定",
              x.label ?? "操作名なし",
              x.startedMs == null
                ? "開始時刻不明"
                : new Date(x.startedMs).toLocaleString(),
              x.id,
            ].join("　"),
          ),
          ...item.commands.map(
            (x) => x.command + "　exit " + x.exit + "\n" + x.output,
          ),
        ].join("\n\n"),
      );
    }),
  );
  if (row.patchAvailable)
    n.append(
      button("差分を保存", async () => {
        const { patch } = await api("patch", params);
        const a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([patch], { type: "text/plain" }));
        a.download = row.run + ".patch";
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      }),
    );
  return n;
}
function render() {
  const { threads, turns, active, money: m, git, blocked } = data;
  el("usage").textContent = "使用量 " + money(m.spent);
  el("usage").disabled = false;
  el("branch").textContent = git
    ? "⑂ " + git.branch + " · " + git.head.slice(0, 7)
    : project.id;
  el("connection").textContent = active ? "実行中" : "接続済み";
  el("resume").hidden = !active || active.thread === thread;
  el("resume").textContent = "実行中の会話を開く";
  el("send").hidden = !!active;
  el("send").disabled = blocked || sending;
  el("stop").hidden = !active || active.thread !== thread;
  if (blocked)
    warn(
      Error(
        "未確定の操作があります。実行記録を確認し、サーバーで照合してください。",
      ),
    );
  el("threads").replaceChildren(
    ...threads.map((t) => {
      const b = button(t.title + " · " + t.count, () => select(t.id));
      b.setAttribute("aria-current", String(t.id === thread));
      return b;
    }),
  );
  const rows = [...turns, ...older];
  const hash = JSON.stringify(rows);
  if (last === hash) return;
  const chat = el("chat"),
    messages = el("messages");
  const bottom =
    !last || chat.scrollHeight - chat.clientHeight - chat.scrollTop < 80;
  last = hash;
  messages.replaceChildren(...rows.reverse().map(article));
  el("more").hidden =
    rows.length >= (threads.find((t) => t.id === thread)?.count ?? 0);
  if (!rows.length) {
    const welcome = node("section", "", "empty");
    welcome.append(
      node("h1", "何を開発しますか？"),
      node(
        "p",
        "会話ごとに履歴を分けます。作業ファイルとブランチはプロジェクト内で共有されます。",
      ),
    );
    if (project.models.some((x) => x.api === "demo"))
      welcome.append(
        node(
          "p",
          "デモ用サンプルでは /prepare で修正し、次に /verify で検証・コミットできます。",
        ),
      );
    messages.append(welcome);
  }
  if (bottom) chat.scrollTop = chat.scrollHeight;
}
async function refresh() {
  clearTimeout(timer);
  const v = ++version;
  try {
    const snapshot = await api("snapshot");
    if (v !== version) return;
    if (older.length && data) {
      // Keep the previously expanded window. Other tabs can advance by more
      // than one page between polls, and rowids are shared across threads.
      const previous = [...data.turns, ...older];
      const boundary = previous[0].cursor;
      const bridge = [];
      let cursor = snapshot.turns.at(-1)?.cursor;
      while (cursor > boundary) {
        const page = await api("snapshot", { before: cursor });
        if (v !== version) return;
        if (!page.turns.length) break;
        bridge.push(...page.turns);
        cursor = page.turns.at(-1).cursor;
      }
      older = [...bridge, ...previous.filter((x) => x.cursor < cursor)];
    }
    data = snapshot;
    render();
  } catch (e) {
    if (v === version) {
      el("connection").textContent = "再接続中";
      warn(e);
    }
  } finally {
    if (v === version) timer = setTimeout(refresh, data?.active ? 900 : 4000);
  }
}
function select(id) {
  thread = id;
  sessionStorage.setItem("thread-" + project.id, id);
  el("prompt").value = "";
  older = [];
  last = "";
  data = null;
  el("usage").disabled = true;
  el("stop").hidden = true;
  el("send").disabled = true;
  el("resume").hidden = true;
  el("more").hidden = true;
  el("messages").replaceChildren();
  el("threads").replaceChildren();
  warn();
  return refresh();
}
function switchProject() {
  project = projects[el("project").selectedIndex];
  sessionStorage.setItem("project", project.id);
  el("route").replaceChildren(
    ...project.models.map((m) => new Option(m.id + " · " + m.model, m.id)),
  );
  policy();
  return select(
    sessionStorage.getItem("thread-" + project.id) ?? crypto.randomUUID(),
  );
}
el("project").onchange = switchProject;
el("new").onclick = () => select(crypto.randomUUID());
el("resume").onclick = () => select(data.active.thread);
el("more").onclick = async () => {
  if (!data || el("more").disabled) return;
  // A poll must not replace the newest page between choosing the cursor
  // and appending its predecessor.
  clearTimeout(timer);
  const v = ++version;
  el("more").disabled = true;
  try {
    const before = (older.at(-1) ?? data.turns.at(-1)).cursor;
    const page = await api("snapshot", { before });
    if (v !== version) return;
    older.push(...page.turns);
    render();
    el("chat").scrollTop = 0;
  } catch (e) {
    if (v === version) warn(e);
  } finally {
    el("more").disabled = false;
    if (v === version) timer = setTimeout(refresh, data?.active ? 900 : 4000);
  }
};
el("login").onsubmit = async (e) => {
  e.preventDefault();
  token = el("key").value;
  el("key").value = "";
  try {
    projects = await api("projects");
    el("project").replaceChildren(
      ...projects.map((p) => new Option(p.id, p.id)),
    );
    const saved = sessionStorage.getItem("project");
    if (projects.some((p) => p.id === saved)) el("project").value = saved;
    el("gate").hidden = true;
    el("desk").hidden = false;
    await switchProject();
  } catch (e) {
    token = "";
    el("error").textContent = e.message;
  }
};
el("stop").onclick = async () => {
  try {
    await api("cancel", { intent: data.active.intent });
    await refresh();
  } catch (e) {
    warn(e);
  }
};
el("prompt").onkeydown = (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter")
    el("compose").requestSubmit();
};
let pending;
el("compose").onsubmit = async (e) => {
  e.preventDefault();
  const prompt = el("prompt").value;
  if (!prompt.trim() || sending || !data || data.active || data.blocked) return;
  sending = true;
  el("send").disabled = true;
  warn();
  const payload = {
    project: project.id,
    thread,
    prompt,
    route: el("route").value,
    contextTurns: Number(el("context").value),
  };
  if (pending?.key !== JSON.stringify(payload))
    pending = { key: JSON.stringify(payload), intent: crypto.randomUUID() };
  const intent = pending.intent;
  try {
    await api("submit", { ...payload, intent });
    pending = null;
    if (thread === payload.thread && el("prompt").value === prompt)
      el("prompt").value = "";
    last = "";
  } catch (e) {
    warn(Error(e.message + "　受付状況は履歴で確認できます。"));
  } finally {
    sending = false;
    await refresh();
  }
};
