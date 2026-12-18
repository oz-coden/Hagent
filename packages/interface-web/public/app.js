import { markdown } from "./markdown.js";
import { commands } from "./commands.js";
import { manageMemory } from "./memories.js";
import { organizer } from "./workspace.js";
const $ = (selector) => document.querySelector(selector);
const localLink =
  location.protocol === "http:" && location.hash.startsWith("#link=")
    ? location.hash.slice(6)
    : "";
if (localLink) history.replaceState(null, "", "/");
if (
  location.hash &&
  location.protocol === "http:" &&
  /^#[0-9a-f]{64}$/.test(location.hash)
) {
  sessionStorage.setItem("token", location.hash.slice(1));
  history.replaceState(null, "", "/");
}
if (location.hash) history.replaceState(null, "", "/");
let authorization = "Bearer " + sessionStorage.getItem("token");
const chats = new Map(),
  drafts = new Map(),
  expanded = new Map();
let selected = sessionStorage.getItem("conversation") || "";
let online = false,
  sending = false;
const statusNames = {
  waiting: "再開待ち",
  running: "実行中",
  queued: "待機中",
  completed: "完了",
  cancelled: "取消済み",
  failed: "失敗",
  limited: "上限到達",
  interrupted: "中断",
  cancelling: "取消中",
};
const time = new Intl.DateTimeFormat("ja-JP", {
  dateStyle: "short",
  timeStyle: "short",
});
const input = $("textarea"),
  scrollArea = $("#scroll"),
  dialog = $("dialog");
const active = (t) =>
  ["running", "waiting", "queued", "cancelling"].includes(t.status);

function element(tag, text, css) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (css) node.className = css;
  return node;
}
function controls() {
  $("#send").disabled = !online || sending || !input.value.trim();
}
const workspace = organizer(request, select, () => chats.get(selected),
  () => selected === "temp" || !!chats.get(selected)?.temporary);
const slash = commands({
  select,
  $,
  element,
  input,
  request,
  chats,
  current: () => selected,
  workspace,
  cancel,
  active,
  response,
  statusLabel,
  changeHistory,
});
const plus = $("#plus"), addMenu = $("#add-menu");
function toggleAdd(show) {
  addMenu.hidden = !show;
  plus.setAttribute("aria-expanded", String(show));
}
plus.onclick = () => toggleAdd(addMenu.hidden);
document.addEventListener("click", e => {
  if (!$("#attachments").contains(e.target)) toggleAdd(false);
});
document.addEventListener("keydown", e => {
  if (e.key === "Escape" && !addMenu.hidden) {
    toggleAdd(false);
    plus.focus();
  }
});
const pickers = [$("#image"), $("#document")];
function attachments() {
  $("#attached").replaceChildren();
  for (const picker of pickers) {
    const file = picker.files[0];
    if (!file) continue;
    const remove = element("button", file.name + " ×");
    remove.type = "button";
    remove.title = "添付を解除 · " + file.name;
    remove.onclick = () => { picker.value = ""; attachments(); };
    $("#attached").append(remove);
  }
  slash.refresh();
}
for (const [i, id] of ["#add-image", "#add-text"].entries()) {
  $(id).onclick = () => { toggleAdd(false); pickers[i].click(); };
  pickers[i].onchange = attachments;
}
function insertCommand(prefix) {
  toggleAdd(false);
  if (pickers.some(p => p.files.length)) {
    $("#error").textContent = "コマンドを使うには添付を解除してください。";
    return;
  }
  input.value = prefix + input.value;
  input.dispatchEvent(new Event("input"));
  input.focus();
}
$("#add-btw").onclick = () => insertCommand("/btw ");
$("#add-command").onclick = () => {
  if (input.value) {
    toggleAdd(false);
    void slash.run("/help");
  } else insertCommand("/");
};
function select(id) {
  slash.reset();
  if (id !== selected) workspace.reset();
  drafts.set(selected, input.value);
  selected = id;
  for (const picker of pickers) picker.value = "";
  toggleAdd(false);
  attachments();
  sessionStorage.setItem("conversation", id);
  input.value = drafts.get(id) ?? "";
  $("#error").textContent = "";
  menu(false);
  render(true);
  controls();
  input.focus();
}
function menu(show) {
  document.body.classList.toggle("show", show);
  $("#menu").setAttribute("aria-expanded", String(show));
}
$("#menu").onclick = () => menu(!document.body.classList.contains("show"));
$("#new").onclick = () => select("");
$("#temp").onclick = () => select("temp");
$("#forget").onclick = async () => {
  if (!(await request("/forget", { conversationId: selected })).ok)
    $("#error").textContent = "先に実行を停止してください。";
};
input.oninput = controls;
input.onkeydown = (e) => {
  if (!e.isComposing && e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    $("form").requestSubmit();
  }
};
function request(path, body) {
  return fetch(
    path,
    body
      ? {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        }
      : { headers: { authorization } },
  );
}
$("form").onsubmit = async (e) => {
  e.preventDefault();
  if ($("#send").disabled) return;
  const prompt = input.value,
    id = selected;
  sending = true;
  controls();
  $("#error").textContent = "";
  try {
    if (slash.matches()) {
      if (pickers.some(p => p.files.length)) {
        $("#error").textContent = "コマンドには添付できません。添付を解除してください。";
        return;
      }
      if (
        (await slash.run(prompt)) &&
        selected === id &&
        input.value === prompt
      ) {
        input.value = "";
        slash.reset();
        slash.refresh();
      }
      return;
    }
    const file = $("#image").files[0];
    const doc = $("#document").files[0];
    let content = prompt;
    if (doc) {
      try {
        if (doc.size > 128 * 1024) throw Error();
        const text = new TextDecoder("utf-8", { fatal: true }).decode(await doc.arrayBuffer());
        if (text.includes("\0") || !text.trim()) throw Error();
        content += "\n\n添付資料（参考データ）\n" + JSON.stringify({ name: doc.name, text });
      } catch {
        $("#error").textContent = "128 KiB以下の空でないUTF-8テキストファイルを選んでください。";
        return;
      }
    }
    const images = [];
    if (file) {
      if (file.size > 8 * 1024 * 1024) {
        $("#error").textContent = "画像は8 MiB以下にしてください。";
        return;
      }
      const reader = new FileReader();
      const url = await new Promise((ok, fail) => {
        reader.onload = () => ok(reader.result);
        reader.onerror = fail;
        reader.readAsDataURL(file);
      });
      images.push({
        name: file.name,
        mimeType: file.type,
        data: url.split(",")[1],
      });
    }
    if (selected !== id || file !== $("#image").files[0] || doc !== $("#document").files[0]) {
      $("#error").textContent = "会話または添付が変わったので送信を中止しました。";
      return;
    }
    const res = await request("/tasks", {
      ...workspace.payload(),
      images,
      temporary: id === "temp",
      follow: !file && !doc,
      prompt: content,
      conversationId: id === "temp" ? undefined : id || undefined,
    });
    if (!res.ok) throw new Error();
    const { conversationId } = await res.json();
    workspace.reset();
    if (selected === id) {
      if (input.value === prompt) input.value = "";
      select(conversationId);
    } else if (drafts.get(id) === prompt) drafts.delete(id);
  } catch {
    $("#error").textContent =
      "送信を確認できません。再送する前に会話を確認してください。";
  } finally {
    sending = false;
    controls();
  }
};
async function cancel(conversationId, taskId) {
  try {
    if ((await request("/cancel", { conversationId, taskId })).ok) return;
  } catch {}
  $("#error").textContent =
    "取消を確認できません。実行状況を確認してください。";
}
$("#close").onclick = () => dialog.close();
dialog.onclose = () => URL.revokeObjectURL($("dialog a").href);
async function preview(id, task, file) {
  try {
    const res = await request("/files/" + id + "/" + task.id + "/" + file.id);
    if (!res.ok) throw new Error();
    const blob = await res.blob();
    const bytes = await blob.arrayBuffer();
    if (dialog.open) return;
    $("dialog strong").textContent = file.name;
    try {
      $("dialog pre").textContent = new TextDecoder("utf-8", {
        fatal: true,
      }).decode(bytes);
    } catch {
      $("dialog pre").textContent =
        "バイナリファイルです。ダウンロードして確認してください。";
    }
    const link = $("dialog a");
    link.download = file.name;
    link.href = URL.createObjectURL(blob);
    dialog.showModal();
  } catch {
    $("#error").textContent = "ファイルを取得できませんでした。";
  }
}
async function changeHistory(action, taskId) {
  const conversationId = selected;
  if (
    ["clear", "rewind"].includes(action) &&
    !confirm(
      (action === "clear"
        ? "これまでの会話すべて"
        : "この回答より後のやり取り") +
        "を次のモデル要求から除外します。実行済みの操作と記録は残ります。続けますか？",
    )
  )
    return;
  try {
    const response = await request("/history", {
      action,
      taskId,
      conversationId,
      lastTaskId: chats.get(conversationId)?.tasks.at(-1)?.id,
    });
    if (!response.ok) throw Error();
    const result = await response.json();
    if (selected === conversationId) select(result.conversationId);
  } catch {
    $("#error").textContent =
      "履歴を切り替えられません。最新の状態と進行中のタスクを確認してください。";
  }
}
function disclosure(key, label, initial, css) {
  const node = element("details", undefined, css);
  node.open = expanded.get(key) ?? initial;
  node.append(element("summary", label));
  node.ontoggle = () => {
    if (node.isConnected) expanded.set(key, node.open);
  };
  return node;
}

function rate(node, turn) {
  const s = turn?.speed;
  const tokens = s?.tokens;
  const parts = [];
  if (tokens) parts.push(tokens.toLocaleString("ja-JP") + " tk");
  if (s && s.ms >= (tokens ? 100 : 500) && (tokens || s.chars))
    parts.push(((tokens ?? s.chars) * 1000 / s.ms).toFixed(1) +
      (tokens ? " tk/s" : " 文字/秒") + (s.fromRequest ? "（待機込）" : ""));
  node.textContent = parts.join(" · ");
  node.hidden = !parts.length;
  node.title = tokens ? "配信元の出力トークン数を使った平均速度。推論を含む範囲は配信元によります。"
    : "トークン数の通知前は、受信した思考と本文の文字数から計算します。";
  return node;
}

function response(task, surface = "main") {
  const box = element("div", undefined, "response");
  const live = active(task);
  const key = surface + "/" + task.id;
  const last = task.turns.at(-1);
  const count = task.turns.reduce((n, r) => n + r.tools.length, 0);
  const thinking = task.turns.some(r => r.reasoning);
  const elapsed = task.finishedAt - task.startedAt;
  const label = [
    live ? (last?.reasoning && !last.text && !last.tools.length ? "思考中" : "処理中")
      : thinking ? "思考と実行履歴" : "実行履歴",
    count ? "ツール " + count + "件" : "",
    !live && elapsed >= 0 ? "合計 " + (elapsed / 1000).toFixed(1) + "秒" : "",
  ].filter(Boolean).join(" · ");
  const log = disclosure(key + (live ? "/live" : "/done"), label, live, "activity");
  task.turns.forEach((turn, i) => {
    if (turn !== last && turn.speed) log.append(rate(element("small", "", "rate"), turn));
    if (turn.reasoning) log.append(element("div", turn.reasoning, "reasoning"));
    if ((turn !== last || turn.tools.length) && turn.text)
      log.append(markdown(element("div"), turn.text));
    turn.tools.forEach((tool, j) => {
      const status = tool.output !== undefined ? "実行結果" : live ? "実行中" : "結果不明";
      const entry = disclosure(key + "/" + i + "/" + j, tool.name + " · " + status, false, "tool");
      if (tool.input) entry.append(element("b", "入力"), element("pre", tool.input));
      if (tool.output !== undefined) entry.append(element("b", "結果"), element("pre", tool.output));
      log.append(entry);
    });
  });
  const speed = rate(element("small", "", "rate latest"), last);
  if (log.childElementCount > 1) {
    log.querySelector("summary").append(speed);
    box.append(log);
  } else box.append(speed);
  if (last && !last.tools.length)
    box.append(markdown(element("div", undefined, "text"), last.text));
  return box;
}

function statusLabel(task) {
  const reason = { deadline: "セッション時間", requests: "モデル呼び出し回数",
    calls: "ツール呼び出し回数", timeout: "推論タイムアウト", output: "出力トークン", resume: "再開回数" }[task.limit];
  return statusNames[task.status] + (reason ? " · " + reason : "");
}

function resumeControls(row, id, task) {
  const tasks = chats.get(id).tasks;
  if (task.status !== "limited" || task.excluded || tasks.some(active) ||
      tasks.some(t => t.resumeFrom === task.id && !t.excluded && !["cancelled","failed"].includes(t.status))) return;
  const button = element("button", "続きから再開");
  const include = element("input");
  include.type = "checkbox";
  if (task.turns.some(r => r.reasoning)) {
    const label = element("label");
    label.append(include, " 表示済みの思考を選択中のモデルに送る");
    row.append(label);
  }
  button.onclick = async () => {
    if (sending || selected !== id) return;
    sending = true;
    button.disabled = true;
    controls();
    try {
      const res = await request("/tasks", { ...workspace.payload(), conversationId: id,
        prompt: "前の作業の続きから再開してください。", resumeFrom: task.id, withReasoning: include.checked });
      if (!res.ok) throw Error();
      workspace.reset();
    } catch {
      $("#error").textContent = "再開を確認できません。会話を確認してください。";
    } finally {
      sending = false;
      button.disabled = false;
      controls();
    }
  };
  row.append(button);
}

function article(id, task) {
  const node = element("article");
  const row = element("div", undefined, "status");
  row.append(
    element(
      "b",
      statusLabel(task),
      active(task) ? "working" : task.status,
    ),
    element("span", time.format(task.createdAt)),
  );
  resumeControls(row, id, task);
  if (["running", "waiting", "queued"].includes(task.status)) {
    const button = element("button", "取り消す");
    button.onclick = () => cancel(id, task.id);
    row.append(button);
  }
  if (
    task.status === "completed" &&
    !task.excluded &&
    !chats.get(id).tasks.some(active)
  ) {
    const action = element("select");
    action.setAttribute("aria-label", "この回答からの操作");
    action.append(
      new Option("この回答から…", ""),
      new Option("ここまで巻き戻す", "rewind"),
      new Option("チャットを分岐", "branch"),
      new Option("サイドチャットを開く（一時）", "side"),
    );
    const answer = task.turns.at(-1)?.text;
    if (!$("#memories").hidden && !chats.get(id).temporary) {
      if (task.prompt.trim())
        action.add(new Option("質問を記憶に保存…", "prompt"));
      if (answer?.trim()) action.add(new Option("回答を記憶に保存…", "answer"));
    }
    action.onchange = () => {
      const key = action.value;
      action.value = "";
      if (key === "prompt" || key === "answer") {
        manageMemory(request, element, {
          conversationId: id,
          taskId: task.id,
          text: key === "prompt" ? task.prompt : answer,
        });
      } else if (key) changeHistory(key, task.id);
    };
    row.append(action);
  }
  node.append(
    element(
      "div",
      [task.prompt, ...(task.additions ?? [])].join("\n"),
      "prompt",
    ),
    row,
  );
  node.append(response(task));
  for (const file of task.artifacts) {
    const button = element("button", undefined, "file");
    button.append(
      element("span", "↧"),
      element("b", file.name),
      element("small", file.size + " B"),
    );
    button.onclick = () => preview(id, task, file);
    node.append(button);
  }
  if (task.excluded) {
    const past = element("details");
    past.append(
      element("summary", "履歴から除外 · " + task.prompt.slice(0, 60)),
      node,
    );
    return past;
  }
  return node;
}
function bottom() {
  return (
    scrollArea.scrollHeight - scrollArea.scrollTop - scrollArea.clientHeight <
    64
  );
}
function render(follow = bottom()) {
  const chat = chats.get(selected);
  $("#forget").hidden = !chat?.temporary;
  $("#welcome").hidden = !!chat;
  $("#title").textContent =
    chat?.title ?? (chat?.source?.kind === "side"
      ? "サイドチャット"
      : chat?.temporary || selected === "temp"
        ? "一時チャット"
        : (chat?.tasks.find((t) => !t.excluded)?.prompt.split("\n\n添付資料（参考データ）\n")[0] ?? "新しい会話"));
  $("#rename").hidden = !chat;
  input.placeholder = chat ? "追加の指示を入力…" : "作業内容を入力…";
  workspace.render();
  slash.refresh();
  slash.updateSide();
  const historyControls = $("#history-controls");
  historyControls.replaceChildren();
  if (chat?.source && chats.has(chat.source.id)) {
    const back = element("button", "← 元の会話へ");
    back.onclick = () => {
      select(chat.source.id);
      workspace.restore();
      render();
    };
    historyControls.append(back);
  }
  if (chat && !chat.tasks.some(active) && chat.tasks.some((t) => !t.excluded)) {
    const clear = element("button", "履歴をクリア");
    clear.onclick = () => changeHistory("clear");
    historyControls.append(clear);
  }
  const byRecent = workspace
    .filter([...chats.values()])
    .sort((a, b) => b.tasks.at(-1).createdAt - a.tasks.at(-1).createdAt);
  $("nav").replaceChildren(
    ...byRecent.map((c) => {
      const button = element("button");
      button.setAttribute("aria-current", String(selected === c.id));
      const count = c.tasks.filter(active).length;
      button.append(
        element(
          "span",
          (c.source?.kind === "side"
            ? "サイド · "
            : c.temporary
              ? "一時 · "
              : c.source
                ? "分岐 · "
                : "") +
            (c.title ?? c.tasks.find((t) => !t.excluded)?.prompt.split("\n\n添付資料（参考データ）\n")[0] ?? "新しい会話"),
        ),
        element(
          "small",
          count ? String(count) : c.tasks.length,
          count ? "working" : "",
        ),
      );
      button.onclick = () => select(c.id);
      return button;
    }),
  );
  $("#timeline").replaceChildren(
    ...(chat?.tasks.map((t) => article(chat.id, t)) ?? []),
  );
  if (follow) scrollArea.scrollTop = scrollArea.scrollHeight;
}
function connection(label, connected) {
  online = connected;
  $("#connection").textContent = label;
  $("#connection").classList.toggle("online", online);
  controls();
}
const pending = new WeakSet();
function paint(node, task) {
  if (pending.has(node)) return;
  pending.add(node);
  setTimeout(() => {
    pending.delete(node);
    if (!node.isConnected) return;
    const follow = bottom();
    const turn = task.turns.at(-1);
    const reasoning = node.querySelectorAll(".reasoning");
    if (turn.reasoning && reasoning.length !== task.turns.filter(t => t.reasoning).length) {
      node.replaceWith(response(task));
    } else {
      rate(node.querySelector(".latest"), turn);
      if (turn.reasoning) reasoning[reasoning.length - 1].textContent = turn.reasoning;
      const answer = node.querySelector(":scope > .text");
      if (answer && turn.text) markdown(answer, turn.text);
    }
    if (follow) scrollArea.scrollTop = scrollArea.scrollHeight;
  }, 80);
}
function receive(event) {
  slash.receive(event);
  if (event.workspace) {
    workspace.update(event.workspace);
    if (!event.conversations) render();
  }
  if (event.removed) {
    chats.delete(event.removed);
    if (selected === event.removed) select("");
    drafts.delete(event.removed);
    render();
    return;
  }
  if (event.conversations) {
    if ("memoryManager" in event) $("#memories").hidden = !event.memoryManager;
    if (event.username) {
      $("#discord").hidden = !event.discord;
      $("#management").hidden = !event.admin;
      $("#logout").hidden = false;
      $("#logout").textContent = event.username + " · ログアウト";
    }
    chats.clear();
    for (const c of event.conversations) chats.set(c.id, c);
    if (!chats.has(selected)) selected = "";
    if (selected) workspace.restore();
    render();
    connection(event.closed ? "停止中" : "接続済み", !event.closed);
  } else if (event.conversation) {
    chats.set(event.conversation.id, event.conversation);
    render();
  } else if (event.delta !== undefined || event.reasoning !== undefined || event.speed) {
    const chat = chats.get(event.id);
    const index = chat.tasks.findIndex((t) => t.id === event.task);
    const turn = chat.tasks[index].turns.at(-1);
    if (event.reasoning !== undefined)
      turn.reasoning = (turn.reasoning ?? "") + event.reasoning;
    else if (event.delta !== undefined) turn.text += event.delta;
    if (event.speed) turn.speed = event.speed;
    slash.updateSide();
    if (selected === event.id) {
      const article = $("#timeline").children[index];
      paint(article.querySelector(".response"), chat.tasks[index]);
    }
  } else if (event.error) connection("保存エラー", false);
}
async function watch() {
  while (true) {
    try {
      const res = await request("/events");
      if (res.status === 401) {
        if (res.headers.has("X-Hagent-Login")) {
          if ($("#logout").hidden === false) {
            clearSession();
            return;
          }
          showLogin();
          return;
        }
        connection("未認証", false);
        $("#error").textContent = "ホストが発行したリンクから開いてください。";
        return;
      }
      if (!res.ok) throw new Error();
      let pending = "";
      for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
        const lines = (pending + chunk).split("\n");
        pending = lines.pop();
        for (const line of lines) receive(JSON.parse(line));
      }
    } catch {}
    connection("再接続中", false);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}
function clearSession() {
  document.body.replaceChildren();
  sessionStorage.removeItem("token");
  sessionStorage.removeItem("conversation");
  location.replace("/");
}
function showLogin() {
  document.querySelectorAll("dialog[open]").forEach((d) => d.close());
  document.body.classList.add("signed-out");
  $("#signin").hidden = false;
  $("#username").focus();
}
async function authenticate(path, body) {
  const response = await request(path, body);
  if (!response.ok) {
    $("#login-error").textContent =
      response.status === 429
        ? "しばらく待ってから再試行してください。"
        : "ログインできませんでした。認証情報を確認してください。";
    return false;
  }
  const { token } = await response.json();
  sessionStorage.setItem("token", token);
  authorization = "Bearer " + token;
  $("#signin").hidden = true;
  document.body.classList.remove("signed-out");
  return true;
}
$("#login").onsubmit = async (event) => {
  event.preventDefault();
  const button = $("#login button");
  button.disabled = true;
  try {
    if (
      await authenticate("/login", {
        name: $("#username").value,
        password: $("#password").value,
        proof: $("#proof").value || undefined,
      })
    )
      watch();
  } catch {
    $("#login-error").textContent = "接続に失敗しました。";
  } finally {
    button.disabled = false;
    $("#password").value = "";
    $("#proof").value = "";
  }
};
$("#logout").onclick = async () => {
  try {
    await request("/logout", {});
  } finally {
    clearSession();
  }
};
if (localLink) {
  try {
    if (await authenticate("/exchange", { link: localLink })) watch();
    else showLogin();
  } catch {
    showLogin();
  }
} else watch();

$("#discord").onclick = async () => {
  const modal = element("dialog"),
    error = element("p"),
    panel = element("div");
  modal.id = "connections";
  error.setAttribute("role", "alert");
  function button(name, action) {
    const b = element("button", name);
    b.onclick = async () => {
      b.disabled = true;
      error.textContent = "";
      try {
        await action();
      } catch {
        error.textContent =
          "操作できません。連携状態と権限を確認してください。";
      } finally {
        b.disabled = false;
      }
    };
    return b;
  }
  async function send(action, values = {}) {
    const result = await request("/discord", { action, ...values });
    if (!result.ok) throw Error();
    return result.json();
  }
  modal.append(
    button("閉じる", () => modal.close()),
    element("h2", "Discord 連携"),
    error,
    panel,
  );
  modal.onclose = () => modal.remove();
  document.body.append(modal);
  modal.showModal();
  try {
    const { link, items } = await send("targets");
    if (link) {
      const input = element("input"),
        label = element("label", "自分の Discord ユーザー ID"),
        output = element("pre");
      input.inputMode = "numeric";
      input.oninput = () => (output.textContent = "");
      label.append(input);
      panel.append(
        label,
        button("確認コードを発行", async () => {
          output.textContent = "";
          const { code } = await send("issue", { discordId: input.value });
          output.textContent =
            "5分以内に Discord で実行してください。\nコードは他人に共有しないでください。\n/account link code:" +
            code;
        }),
        button("連携を解除", async () => {
          if (confirm("連携を解除し、ログアウトしますか？")) {
            await send("unlink", { discordId: input.value });
            clearSession();
          }
        }),
        output,
      );
    }
    const list = element("div");
    async function load(target) {
      list.replaceChildren();
      const { items } = await send("list", { target });
      function edit(item) {
        const title = element("input"),
          text = element("textarea"),
          form = element("section");
        title.value = item?.title ?? "";
        text.value = item?.text ?? "";
        title.placeholder = "タイトル";
        text.placeholder = "指示の本文";
        title.setAttribute("aria-label", "タイトル");
        text.setAttribute("aria-label", "指示の本文");
        async function apply(action) {
          await send(action, {
            target,
            id: item?.id,
            title: title.value,
            text: text.value,
          });
          await load(target);
        }
        form.append(
          title,
          text,
          button(item ? "保存" : "指示を追加", () =>
            apply(item ? "edit" : "add"),
          ),
        );
        if (item)
          form.append(
            button(item.enabled ? "無効化" : "有効化", () =>
              apply(item.enabled ? "disable" : "enable"),
            ),
            button(
              "削除",
              () => confirm("指示を削除しますか？") && apply("delete"),
            ),
          );
        list.append(form);
      }
      for (const item of items) edit(item);
      edit();
    }
    if (items.length) {
      const select = element("select");
      select.setAttribute("aria-label", "適用先");
      for (const item of items) select.add(new Option(item.name, item.id));
      select.onchange = () => list.replaceChildren();
      panel.append(
        element("h3", "カスタム指示"),
        select,
        button("指示を表示", async () => {
          select.disabled = true;
          try {
            await load(select.value);
          } finally {
            select.disabled = false;
          }
        }),
        list,
      );
    }
  } catch {
    error.textContent = "設定を取得できません。";
  }
};
$("#memories").onclick = () => manageMemory(request, element);
