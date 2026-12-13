const $ = (id) => document.getElementById(id);
let development = false;
let token,
  csrf,
  intent,
  answer,
  polling = false,
  previous = "";
const state = {
  interrupted: "中断",
  accepted: "受付済み",
  running: "実行中…",
  limited: "出力上限",
  done: "完了",
  failed: "失敗",
  pending: "要照合",
  cancelled: "取消済み",
  timeout: "時間切れ",
};
function operationSummary(item) {
  const parts = [];
  if (item.completedOps) parts.push("操作完了 " + item.completedOps);
  if (item.otherOps) parts.push("未完了 " + item.otherOps);
  if (item.patchAvailable) parts.push("差分あり");
  return parts.join(" · ");
}
function warn(text) {
  $("error").textContent = text;
}
async function api(path, data) {
  const res = await fetch(path, {
    method: data ? "POST" : "GET",
    headers: {
      Authorization: "Bearer " + token,
      "X-CSRF-Token": csrf || "",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
}
$("login").onsubmit = async (e) => {
  e.preventDefault();
  token = $("key").value;
  $("key").value = "";
  try {
    const session = await api("/session", {});
    csrf = session.csrf;
    $("notice").textContent = session.notice;
    development = session.development;
    if (development) {
      $("history").hidden = false;
      $("welcome").querySelector("p").textContent =
        "指定した基準版から依頼ごとに新しいコピーを作成します。変更はパッチで取得できます。";
      $("sample").textContent = "空入力の不具合を修正する ↗";
      await refresh();
    } else {
      $("settings").replaceWith($("notice"));
    }
    $("gate").hidden = true;
    $("desk").hidden = false;
    $("text").focus();
    $("state").textContent = "接続中";
    $("state").className = "online";
    warn("");
    setInterval(
      () =>
        api("/heartbeat", {}).catch(() =>
          warn(
            "接続を確認してください。セッションが切れた場合は再接続してください。",
          ),
        ),
      5000,
    );
  } catch {
    warn("接続できません。セッションキーを確認してください。");
  }
};
$("sample").onclick = () => {
  $("text").value = development
    ? "集計処理を調査し、空入力で失敗する問題を直してビルドとテストを実行してください。"
    : "/square 12";
  $("text").focus();
};
$("text").onkeydown = (e) => {
  if (
    e.key === "Enter" &&
    (e.ctrlKey || e.metaKey) &&
    !e.isComposing &&
    !intent
  )
    $("send").requestSubmit();
};
function line(name, text) {
  const node = document.createElement("article");
  node.className = name;
  node.textContent = text;
  $("log").append(node);
  scroll();
  return node;
}
function scroll() {
  $("log").scrollTop = $("log").scrollHeight;
}
function busy(on) {
  $("submit").hidden = on;
  $("lookup").disabled = on;
  if (on && development) $("settings").open = false;
  if (!on) $("progress").textContent = "";
  $("stop").hidden = !on;
  $("text").disabled = on;
  if (!on) {
    intent = null;
    $("text").focus();
  }
}
function decisions(items) {
  const id = items.map((x) => x.challenge).join();
  if (previous === id) return;
  previous = id;
  const panel = $("approval");
  panel.replaceChildren();
  for (const item of items) {
    const preview = document.createElement("pre");
    preview.textContent =
      (development
        ? "操作の承認 · " +
          item.plan.tool +
          " · " +
          new Date(item.expiresMs).toLocaleTimeString() +
          " まで"
        : "確認用の模擬承認") +
      "\n" +
      JSON.stringify(item.plan, null, 2);
    if (development && item.plan.normalized.diff) {
      const { diff, before, after, ...meta } = item.plan.normalized;
      preview.textContent =
        "編集内容の確認 · " +
        new Date(item.expiresMs).toLocaleTimeString() +
        " まで\n" +
        JSON.stringify(meta, null, 2) +
        "\n" +
        diff;
    }
    panel.append(preview);
    for (const choice of ["approve", "deny"]) {
      const b = document.createElement("button");
      b.textContent = choice === "approve" ? "承認" : "拒否";
      b.onclick = async () => {
        b.disabled = true;
        try {
          await api("/runs/" + intent + "/decision", {
            choice,
            challenge: item.challenge,
          });
        } catch {
          warn("承認が失効したか、操作が拒否されました。");
        }
      };
      panel.append(b);
    }
  }
}
async function poll() {
  if (!intent || polling) return;
  polling = true;
  try {
    const r = await api("/runs/" + intent);
    if (!r.run) {
      warn("送信は受け付けられませんでした。");
      answer.textContent = "未受付";
      busy(false);
      return;
    }
    decisions(r.approvals);
    if (development)
      $("progress").textContent = r.progress?.slice(-4).join(" → ") || "";
    const active = ["running", "accepted"].includes(r.status);
    const footer = [
      state[r.status],
      r.code,
      !active && operationSummary(r),
      ...(r.operations ?? []),
    ]
      .filter(Boolean)
      .join(" · ");
    answer.textContent =
      r.text + (development || r.status === "done" ? "" : "\n" + footer);
    const usage = r.attempts
      ?.map((a) => (a.input ?? "—") + " 入力 / " + (a.output ?? "—") + " 出力")
      .join(" · ");
    $("hint").textContent = usage || footer;
    scroll();
    if (!active) {
      if (development) {
        answer.append(document.createTextNode("\n" + footer + " · " + r.run));
        for (const { command, exit, output } of r.commands ?? []) {
          const details = document.createElement("details"),
            summary = document.createElement("summary"),
            pre = document.createElement("pre");
          summary.textContent = command + " · 終了コード " + exit;
          pre.textContent = output;
          details.append(summary, pre);
          answer.append(details);
        }
        if (r.patchAvailable) attachPatch(answer, intent);
        scroll();
        void refresh().catch(() => warn("履歴の更新に失敗しました。"));
      }
      busy(false);
    }
  } catch (e) {
    if (["401", "403", "404"].includes(e.message)) {
      warn("状態を確認できません。再送せず接続を確認してください。");
      busy(false);
    } else warn("通信が途切れました。状態を再照会しています。");
  } finally {
    polling = false;
    if (intent) setTimeout(poll, 350);
  }
}
$("send").onsubmit = async (e) => {
  e.preventDefault();
  const text = $("text").value;
  if (intent || !text.trim() || $("submit").disabled) return;
  $("submit").disabled = true;
  warn("");
  try {
    intent = (await api("/intents", {})).intent;
    busy(true);
    $("welcome").hidden = true;
    line("user", text);
    answer = line("answer", "受付中…");
    $("text").value = "";
    try {
      await api("/runs", { intent, text });
    } catch (e) {
      if (/^\d+$/.test(e.message)) throw e;
      await api("/runs", { intent, text });
    }
    void poll();
  } catch {
    warn("受付を確認できません。");
    if (intent) void poll();
    else busy(false);
  } finally {
    $("submit").disabled = false;
  }
};
$("stop").onclick = async () => {
  try {
    await api("/runs/" + intent + "/cancel", {});
  } catch {
    warn("中止を確認できません。");
  }
};

async function refresh() {
  const { items, usage: u } = await api("/history");
  $("budget").textContent =
    "今月の残枠 " +
    u.remaining.toLocaleString() +
    " / " +
    u.limit.toLocaleString() +
    " tokens · 入力 " +
    u.input +
    " · 出力 " +
    u.output +
    " · 予約・保留 " +
    u.held +
    " · 要照合 " +
    u.pending +
    "件";
  $("recent").replaceChildren(
    ...items.map(
      (item) =>
        new Option(
          [
            item.acceptedMs == null
              ? ""
              : new Date(item.acceptedMs).toLocaleString("ja-JP"),
            item.run.slice(0, 8),
            state[item.status] ?? item.status,
            item.code,
            operationSummary(item),
          ]
            .filter(Boolean)
            .join(" · "),
          item.intent,
        ),
    ),
  );
  $("lookup").hidden = $("recent").hidden = !items.length;
}
$("lookup").onclick = async () => {
  if (intent || !$("recent").value) return;
  intent = $("recent").value;
  $("welcome").hidden = true;
  answer = line("answer", "照会中…");
  busy(true);
  await poll();
};
function attachPatch(node, id) {
  const button = document.createElement("button");
  button.className = "quiet patch";
  button.textContent = "差分を確認";
  node.append(button);
  button.onclick = async () => {
    try {
      const { patch } = await api("/runs/" + id + "/patch");
      const pre = document.createElement("pre");
      pre.className = "changes";
      pre.textContent = patch;
      const download = document.createElement("button");
      download.textContent = "パッチを保存";
      download.onclick = () => {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(
          new Blob([patch], { type: "text/plain" }),
        );
        link.download = "changes-" + id + ".patch";
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 10000);
      };
      button.replaceWith(pre, download);
      scroll();
    } catch {
      warn("差分を取得できません。閲覧権と実行結果を確認してください。");
    }
  };
}
