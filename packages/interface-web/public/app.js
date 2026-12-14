const $ = (selector) => document.querySelector(selector);
if (location.hash) {
  sessionStorage.setItem("token", location.hash.slice(1));
  history.replaceState(null, "", "/");
}
const authorization = "Bearer " + sessionStorage.getItem("token");
const chats = new Map(),
  drafts = new Map(),
  expanded = new Set();
let selected = sessionStorage.getItem("conversation") || "";
let online = false,
  sending = false;
const statusNames = {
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
const active = (t) => ["running", "queued", "cancelling"].includes(t.status);

function element(tag, text, css) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (css) node.className = css;
  return node;
}
function controls() {
  $("#send").disabled = !online || sending || !input.value.trim();
}
function select(id) {
  drafts.set(selected, input.value);
  selected = id;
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
    const res = await request("/tasks", {
      prompt,
      conversationId: id || undefined,
    });
    if (!res.ok) throw new Error();
    const { conversationId } = await res.json();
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
function article(id, task) {
  const node = element("article");
  const row = element("div", undefined, "status");
  row.append(
    element(
      "b",
      statusNames[task.status],
      active(task) ? "working" : task.status,
    ),
    element("span", time.format(task.createdAt)),
  );
  if (["running", "queued"].includes(task.status)) {
    const button = element("button", "取り消す");
    button.onclick = () => cancel(id, task.id);
    row.append(button);
  }
  node.append(element("div", task.prompt, "prompt"), row);
  task.turns.forEach((turn, i) => {
    node.append(
      element("div", "モデル要求 " + (i + 1), "turn"),
      element("div", turn.text, "text"),
    );
    turn.tools.forEach((tool, j) => {
      const key = [task.id, i, j].join("/");
      const details = element("details");
      details.open = expanded.has(key);
      details.ontoggle = () => {
        if (details.isConnected) {
          if (details.open) expanded.add(key);
          else expanded.delete(key);
        }
      };
      const label =
        tool.output !== undefined
          ? "実行結果"
          : active(task)
            ? "実行中"
            : "結果不明";
      details.append(element("summary", tool.name + " · " + label));
      if (tool.output !== undefined)
        details.append(element("pre", tool.output));
      node.append(details);
    });
  });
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
  $("#welcome").hidden = !!chat;
  $("#title").textContent = chat?.tasks[0].prompt ?? "新しい会話";
  input.placeholder = chat ? "追加の指示を入力…" : "作業内容を入力…";
  const byRecent = [...chats.values()].sort(
    (a, b) => b.tasks.at(-1).createdAt - a.tasks.at(-1).createdAt,
  );
  $("nav").replaceChildren(
    ...byRecent.map((c) => {
      const button = element("button");
      button.setAttribute("aria-current", String(selected === c.id));
      const count = c.tasks.filter(active).length;
      button.append(
        element("span", c.tasks[0].prompt),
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
function receive(event) {
  if (event.conversations) {
    chats.clear();
    for (const c of event.conversations) chats.set(c.id, c);
    if (!chats.has(selected)) selected = "";
    render();
    connection(event.closed ? "停止中" : "接続済み", !event.closed);
  } else if (event.conversation) {
    chats.set(event.conversation.id, event.conversation);
    render();
  } else if (event.delta !== undefined) {
    const chat = chats.get(event.id);
    const index = chat.tasks.findIndex((t) => t.id === event.task);
    const turn = chat.tasks[index].turns.at(-1);
    turn.text += event.delta;
    if (selected === event.id) {
      const follow = bottom();
      const article = $("#timeline").children[index];
      article.querySelectorAll(".text")[
        chat.tasks[index].turns.length - 1
      ].textContent = turn.text;
      if (follow) scrollArea.scrollTop = scrollArea.scrollHeight;
    }
  } else if (event.error) connection("保存エラー", false);
}
async function watch() {
  while (true) {
    try {
      const res = await request("/events");
      if (res.status === 401) {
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
watch();
