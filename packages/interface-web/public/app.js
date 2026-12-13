const $ = (id) => document.getElementById(id);
let token,
  csrf,
  intent,
  answer,
  polling = false,
  previous = "";
const state = {
  accepted: "受付済み",
  running: "実行中…",
  limited: "出力上限",
  done: "完了",
  failed: "失敗",
  pending: "要照合",
  cancelled: "取消済み",
  timeout: "時間切れ",
};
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
  $("text").value = "/square 12";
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
      "確認用の模擬承認\n" + JSON.stringify(item.plan, null, 2);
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
    const active = ["running", "accepted"].includes(r.status);
    const footer = [state[r.status], r.code, ...(r.operations ?? [])]
      .filter(Boolean)
      .join(" · ");
    answer.textContent = r.text + (r.status === "done" ? "" : "\n" + footer);
    const usage = r.attempts
      ?.map((a) => (a.input ?? "—") + " 入力 / " + (a.output ?? "—") + " 出力")
      .join(" · ");
    $("hint").textContent = usage || footer;
    scroll();
    if (!active) busy(false);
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
