export function manageMemory(request, el, source) {
  const dialog = el("dialog"),
    form = el("fieldset"),
    notice = el("p"),
    list = el("div");
  dialog.id = "memory-panel";
  const title = source ? "チャットから記憶に保存" : "記憶を管理";
  dialog.setAttribute("aria-label", title);
  notice.setAttribute("role", "status");
  function field(tag, name) {
    const input = el(tag);
    input.setAttribute("aria-label", name);
    input.placeholder = name;
    return input;
  }
  const scope = field("select", "保存先"),
    query = field("input", "記憶を検索"),
    draft = field("textarea", "新しい記憶");
  let targets = [];
  function canDiscard(saved, includeDraft = false) {
    const dirty = Array.from(list.querySelectorAll("textarea")).some(
      (input) => input !== saved && input.value !== input.defaultValue,
    );
    return (
      (!dirty && !(includeDraft && draft.value !== draft.defaultValue)) ||
      confirm("保存していない記憶の変更を破棄しますか？")
    );
  }
  async function run(action) {
    if (form.disabled) return;
    form.disabled = true;
    notice.textContent = "";
    try {
      await action();
    } catch {
      list.replaceChildren();
      notice.textContent =
        "操作できません。権限と最新の内容を確認してください。";
    } finally {
      form.disabled = false;
    }
  }
  function button(title, action) {
    const b = el("button", title);
    b.onclick = () => run(action);
    return b;
  }
  async function send(action, fields = {}) {
    const response = await request("/memory", {
      scope: scope.value,
      action,
      ...fields,
    });
    if (!response.ok) throw Error();
    return response.json();
  }
  function options(select, items) {
    for (const item of items) select.add(new Option(item.name, item.id));
  }
  async function load() {
    list.replaceChildren();
    const { items } = await send("list", { query: query.value });
    notice.textContent = items.length + " 件";
    for (const item of items) {
      const row = el("section"),
        editor = field("textarea", "記憶の本文");
      editor.defaultValue = item.text;
      editor.disabled = !item.enabled;
      async function change(action, values) {
        if (!canDiscard(action === "edit" ? editor : undefined)) return;
        await send(action, {
          id: item.id,
          updatedAt: item.updatedAt,
          ...values,
        });
        await load();
      }
      row.append(
        el(
          "small",
          (item.enabled ? "有効" : "無効") +
            " · " +
            new Date(item.updatedAt).toLocaleString("ja-JP"),
        ),
        editor,
      );
      if (item.enabled)
        row.append(
          button("変更を保存", () => change("edit", { text: editor.value })),
        );
      row.append(
        button(item.enabled ? "無効化" : "有効化", () =>
          change(item.enabled ? "disable" : "enable"),
        ),
        button(
          "削除",
          () =>
            confirm(
              "保存済みの記憶を削除しますか？ 過去の会話に含まれる内容は残ります。",
            ) && change("delete"),
        ),
      );
      if (targets.length > 1) {
        const dest = field("select", "移動先");
        options(
          dest,
          targets.filter((t) => t.id !== scope.value),
        );
        row.append(
          dest,
          button(
            "移動",
            () =>
              confirm(
                "保存済みの記憶を「" +
                  dest.selectedOptions[0].text +
                  "」に移動しますか？ 参照できる範囲が変わる場合があります。",
              ) && change("move", { destination: dest.value }),
          ),
        );
      }
      list.append(row);
    }
  }
  const close = el("button", "閉じる");
  close.onclick = () => {
    if (canDiscard(undefined, true)) dialog.close();
  };
  dialog.oncancel = (event) => {
    if (!canDiscard(undefined, true)) event.preventDefault();
  };
  dialog.onclose = () => dialog.remove();
  dialog.append(close, el("h2", title), notice, form);
  document.body.append(dialog);
  dialog.showModal();
  let selected;
  const reload = () => canDiscard() && load();
  scope.onchange = () =>
    run(async () => {
      if (!canDiscard(undefined, true)) {
        scope.value = selected;
        return;
      }
      selected = scope.value;
      draft.value = query.value = "";
      await load();
    });
  query.onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing) run(reload);
  };
  run(async () => {
    targets = (await send("targets")).targets;
    if (!targets.length) {
      notice.textContent = "管理できる保存先がありません。";
      return;
    }
    if (source) {
      scope.onchange = null;
      scope.add(new Option("保存先を選択", ""));
      options(scope, targets);
      draft.defaultValue = source.text;
      form.append(
        el("p", "保存先で参照できる内容になります。必要な部分だけを残してください。"),
        scope,
        draft,
        button("記憶に保存", async () => {
          if (!scope.value || !draft.value.trim()) {
            notice.textContent = "保存先を選び、本文を入力してください。";
            return;
          }
          await send("remember", {
            conversationId: source.conversationId,
            taskId: source.taskId,
            text: draft.value,
          });
          form.replaceChildren();
          draft.defaultValue = draft.value = "";
          notice.textContent = "記憶に保存しました。";
        }),
      );
      return;
    }
    options(scope, targets);
    selected = scope.value;
    form.append(
      el("strong", "保存先"),
      scope,
      draft,
      button("記憶を追加", async () => {
        if (!canDiscard()) return;
        await send("save", { text: draft.value });
        draft.value = query.value = "";
        await load();
      }),
      query,
      button("検索・再読込", reload),
      list,
    );
    await load();
  });
}
