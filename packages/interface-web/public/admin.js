import { reports } from "./reports.js";
const $ = (s) => document.querySelector(s);
const area = $("#workspace"),
  dialog = $("dialog"),
  form = $("form"),
  message = $("#message");
const labels = {
  "web.use": "チャットを利用",
  "web.admin": "管理画面を開く",
  "web.usage.read": "利用統計を閲覧",
  "identity.users.create": "利用者を作成",
  "identity.users.reset": "パスワードを再設定",
  "identity.users.manage": "利用者を有効化・無効化",
  "identity.users.delete": "利用者を削除",
  "identity.roles.manage": "ロールを管理",
  "identity.administrator": "管理者権限",
  calls: "要求回数",
  tokens: "トークン数",
  cost: "原価",
  points: "ポイント",
};
let state,
  tab = "users",
  revision = 0;
const can = (action) => state.actions.includes(action);
const fmt = (n) => n.toLocaleString("ja-JP");
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function button(text, click, cls) {
  const b = el("button", text, cls);
  b.type = "button";
  b.onclick = click;
  return b;
}
function field(parent, title, type = "text", value = "") {
  const label = el("label", title),
    input = el("input");
  input.type = type;
  if (type === "checkbox") input.checked = !!value;
  else {
    input.value = value;
    input.required = true;
  }
  if (type === "password") input.autocomplete = "new-password";
  if (type === "number") input.min = 0;
  label.append(input);
  parent.append(label);
  return input;
}
function group(parent, title) {
  const box = el("fieldset");
  box.append(el("legend", title));
  parent.append(box);
  return box;
}
async function api(action, params = {}) {
  const res = await fetch("/manage", {
    method: "POST",
    headers: {
      authorization: "Bearer " + sessionStorage.getItem("token"),
      "content-type": "application/json",
    },
    body: JSON.stringify({ action, ...params }),
  });
  if (res.status === 401) {
    location.replace("/");
    throw Error();
  }
  if (!res.ok)
    throw Error(
      "操作できませんでした。権限、入力内容、優先順位を確認してください。",
    );
  return res.json();
}
function edit(title, build) {
  const fields = $("#fields");
  fields.replaceChildren(el("h2", title));
  $("#error").textContent = "";
  const save = build(fields);
  form.onsubmit = async (event) => {
    event.preventDefault();
    const submit = $("footer .primary");
    submit.disabled = true;
    try {
      const result = await save();
      dialog.close();
      if (result.cleanupFailed) {
        message.textContent =
          "アカウント削除後のデータ消去に失敗しました。ホスト管理者に連絡してください。対象 ID " +
          result.id;
        return;
      }
      await refresh("保存しました。");
    } catch (e) {
      $("#error").textContent = e.message;
    } finally {
      submit.disabled = false;
    }
  };
  dialog.showModal();
}
$("#close").onclick = () => dialog.close();
dialog.onclose = () => {
  $("#fields").replaceChildren();
  form.onsubmit = null;
};
function bar(title) {
  const row = el("div", undefined, "bar");
  row.append(el("h2", title));
  area.append(row);
  return row;
}
function panel() {
  const box = el("div", undefined, "panel");
  area.append(box);
  return box;
}
function row(box, name, note) {
  const r = el("div", undefined, "row"),
    title = el("div");
  title.append(el("strong", name), el("small", note));
  r.append(title);
  box.append(r);
  return r;
}
function users() {
  const top = bar("利用者 · " + state.users.length);
  if (can("create"))
    top.append(
      button(
        "＋ 利用者を追加",
        () =>
          edit("利用者を追加", (box) => {
            const name = field(box, "ユーザー名"),
              password = field(box, "初期パスワード", "password");
            box.append(el("p", "初期ロールは @everyone です。", "hint"));
            return () =>
              api("create", { name: name.value, password: password.value });
          }),
        "primary",
      ),
    );
  const list = panel();
  for (const user of state.users) {
    const { id, name, enabled, lower } = user;
    const r = row(
      list,
      name,
      id === state.owner
        ? "Owner"
        : [
            "@everyone",
            ...state.roles
              .filter((role) => user.roles.includes(role.id))
              .map((role) => role.name),
          ].join(" · "),
    );
    r.append(
      el("span", enabled ? "有効" : "無効", enabled ? "tag" : "tag muted"),
    );
    if (!lower) continue;
    if (can("assign"))
      r.append(
        button("ロール", () =>
          edit(name + " のロール", (box) => {
            const choices = state.roles
              .filter((role) => role.lower && role.id !== "@everyone")
              .map((role) => [
                role.id,
                field(box, role.name, "checkbox", user.roles.includes(role.id)),
              ]);
            if (!choices.length)
              box.append(el("p", "割り当てられるロールがありません。"));
            return () =>
              api("assign", {
                id,
                roles: choices.filter(([, v]) => v.checked).map(([k]) => k),
              });
          }),
        ),
      );
    if (can("reset"))
      r.append(
        button("再設定", () =>
          edit(name + " のパスワード再設定", (box) => {
            const pw = field(box, "新しいパスワード", "password");
            return () => api("reset", { id, password: pw.value });
          }),
        ),
      );
    if (can("enabled"))
      r.append(
        button(enabled ? "無効化" : "有効化", () =>
          edit(name + " を" + (enabled ? "無効化" : "有効化"), (box) => {
            if (enabled)
              box.append(
                el(
                  "p",
                  "セッションを失効させ、実行中の処理に取消を要求します。",
                ),
              );
            return () => api("enabled", { id, enabled: !enabled });
          }),
        ),
      );
    if (enabled && can("transfer"))
      r.append(
        button("所有権を移譲", () =>
          edit(name + " に所有権を移譲", (box) => {
            box.append(
              el("p", "自分の Owner 権限を失い、全員がログアウトします。"),
            );
            const pw = field(box, "現在のパスワード", "password");
            pw.autocomplete = "current-password";
            return () => api("transfer", { id, password: pw.value });
          }),
        ),
      );
    if (!enabled && can("remove"))
      r.append(
        button(
          "削除",
          () =>
            edit(name + " を完全に削除", (box) => {
              box.append(
                el(
                  "p",
                  "会話と成果物を含む削除は取り消せません。確認のためユーザー名を入力してください。",
                ),
              );
              const confirm = field(box, "ユーザー名");
              return () => api("remove", { id, confirm: confirm.value });
            }),
          "danger",
        ),
      );
  }
}
function editRole(role) {
  edit(role ? "ロールを編集" : "ロールを追加", (box) => {
    const name = field(box, "ロール名", "text", role?.name ?? "");
    const priority = field(box, "優先順位", "number", role?.priority ?? "");
    priority.disabled = role?.id === "@everyone";
    priority.min = priority.disabled ? 0 : 1;
    box.append(
      el("small", "数値が大きいほど優先されます。同じ順位は指定できません。"),
    );
    const grants = group(box, "権限"),
      permissions = new Map();
    for (const key of state.permissionKeys) {
      if (key === "identity.administrator" && priority.disabled) continue;
      const label = el("label", labels[key] ?? key),
        select = el("select");
      select.append(
        new Option("継承", ""),
        new Option("許可", "allow"),
        new Option("拒否", "deny"),
      );
      select.value = role?.permissions[key] ?? "";
      label.append(select);
      grants.append(label);
      permissions.set(key, select);
    }
    box.append(
      el(
        "small",
        "管理者は通常の権限判定を免除されます。通常ロールより高い順位が必要です。",
      ),
    );
    const limits = group(box, "個人ごとの利用枠"),
      allowances = new Map();
    limits.append(el("small", "空欄は継承、0 は利用不可、* は無制限です。"));
    for (const key of state.allowanceKeys) {
      const value = role?.allowances?.[key];
      const input = field(
        limits,
        labels[key] ?? key,
        "text",
        value === "unlimited" ? "*" : (value ?? ""),
      );
      input.required = false;
      input.pattern = "[0-9]+|[*]";
      allowances.set(key, input);
    }
    return () =>
      api("role", {
        id: role?.id ?? crypto.randomUUID(),
        name: name.value,
        priority: priority.valueAsNumber,
        permissions: Object.fromEntries(
          [...permissions]
            .filter(([, v]) => v.value)
            .map(([k, v]) => [k, v.value]),
        ),
        allowances: Object.fromEntries(
          [...allowances]
            .filter(([, v]) => v.value)
            .map(([k, v]) => [
              k,
              v.value === "*" ? "unlimited" : Number(v.value),
            ]),
        ),
      });
  });
}
function roles() {
  const top = bar("ロール · " + state.roles.length);
  top.append(button("＋ ロールを追加", () => editRole(), "primary"));
  const list = panel();
  for (const role of state.roles) {
    const r = row(
      list,
      role.name,
      "優先順位 " +
        role.priority +
        " · " +
        (role.id === "@everyone"
          ? state.users.length
          : state.users.filter((u) => u.roles.includes(role.id)).length) +
        " 人",
    );
    if (role.permissions["identity.administrator"] === "allow")
      r.append(el("span", "管理者", "tag"));
    if (!role.lower) continue;
    r.append(button("編集", () => editRole(role)));
    if (role.id !== "@everyone")
      r.append(
        button(
          "削除",
          () =>
            edit(role.name + " を削除", (box) => {
              box.append(el("p", "全員からこのロールを外します。"));
              return () => api("role", { id: role.id, remove: true });
            }),
          "danger",
        ),
      );
  }
}
async function usage() {
  bar(state.reports ? "利用統計" : "累積利用量");
  const filters = panel(),
    choices = el("div", undefined, "row");
  filters.append(
    el("strong", "対象ロール"),
    choices,
    el(
      "small",
      "未選択ならホスト全体。複数選択時は現在の所属者を重複なく集計します。",
    ),
  );
  const selected = new Set(),
    output = el("div");
  area.append(output);
  for (const role of state.roles) {
    const check = field(choices, role.name, "checkbox");
    check.onchange = () => {
      if (check.checked) selected.add(role.id);
      else selected.delete(role.id);
      load();
    };
  }
  async function load() {
    const request = ++revision;
    output.replaceChildren();
    try {
      if (state.reports) {
        const root = el("div");
        output.replaceChildren(root);
        return reports(
          root,
          (query) => api("usage", { roles: [...selected], query }),
          new Map(state.users.map((u) => [u.id, u.name])),
        );
      }
      const { total, rows } = await api("usage", { roles: [...selected] });
      if (request !== revision) return;
      const tiles = el("div", undefined, "tiles");
      for (const [title, value, missing] of [
        ["要求回数", total.calls, 0],
        ["確定トークン", total.knownTokens, total.unknownTokens],
        ["確定原価 · " + state.unit, total.knownCost, total.unknownCost],
        ...(total.tools === undefined ? [] : [["Tool 実行", total.tools, 0]]),
      ]) {
        const tile = el("div", undefined, "tile");
        tile.append(el("small", title), el("strong", fmt(value)));
        if (missing) tile.append(el("small", "未確定 " + fmt(missing) + " 件"));
        tiles.append(tile);
      }
      const scroll = el("div", undefined, "panel scroll"),
        table = el("table"),
        head = el("tr");
      for (const title of [
        "利用者",
        "要求回数",
        "確定トークン",
        "未確定件数",
        "確定原価 · " + state.unit,
        "未確定件数",
        ...(total.tools === undefined ? [] : ["Tool 実行"]),
      ])
        head.append(el("th", title));
      table.append(head);
      for (const item of rows) {
        const tr = el("tr");
        tr.append(
          el(
            "td",
            state.users.find((u) => u.id === item.id)?.name ?? "削除済み",
          ),
        );
        for (const key of [
          "calls",
          "knownTokens",
          "unknownTokens",
          "knownCost",
          "unknownCost",
          ...(total.tools === undefined ? [] : ["tools"]),
        ])
          tr.append(el("td", fmt(item[key])));
        table.append(tr);
      }
      scroll.append(table);
      output.append(tiles, scroll);
    } catch (e) {
      message.textContent = e.message;
    }
  }
  await load();
}
function enable() {
  bar("複数利用者への移行");
  const box = panel(),
    base = state.roles.find((r) => r.id === "@everyone");
  box.append(
    el(
      "p",
      "現在の利用者が Owner になります。移行は取り消せません。新しい利用者にも適用される @everyone の設定を確認してください。",
    ),
  );
  for (const [key, value] of Object.entries({
    ...base.permissions,
    ...base.allowances,
  }))
    box.append(el("p", (labels[key] ?? key) + " · " + value));
  box.append(
    button(
      "移行する",
      () =>
        edit("複数利用者を有効化", (fields) => {
          const pw = field(fields, "現在のパスワード", "password");
          pw.autocomplete = "current-password";
          return () => api("enable", { password: pw.value });
        }),
      "primary",
    ),
  );
}
async function refresh(note = "") {
  revision++;
  message.textContent = note;
  const nav = $("nav");
  nav.replaceChildren();
  area.replaceChildren();
  try {
    state = await api("view");
    if (!state.owner) {
      enable();
      return;
    }
    const tabs = [["users", "利用者", users]];
    if (can("role")) tabs.push(["roles", "ロール", roles]);
    if (can("usage")) tabs.push(["usage", "利用統計", usage]);
    if (!tabs.some(([key]) => key === tab)) tab = "users";
    for (const [key, name, render] of tabs) {
      const item = button(name, () => {
        tab = key;
        refresh();
      });
      item.setAttribute("aria-current", String(tab === key));
      nav.append(item);
      if (tab === key) render();
    }
  } catch (e) {
    message.textContent = e.message;
  }
}
window.addEventListener("pageshow", () => refresh());
