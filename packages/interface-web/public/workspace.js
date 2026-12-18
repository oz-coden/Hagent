const $ = (s) => document.querySelector(s);
function el(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}
function button(text, fn) {
  const node = el("button", text);
  node.type = "button";
  node.onclick = fn;
  return node;
}
function field(parent, name, type, value) {
  const label = el("label", name),
    node = el(type === "textarea" ? "textarea" : "input");
  if (type !== "textarea") node.type = type;
  if (type === "checkbox") node.checked = !!value;
  else node.value = value ?? "";
  label.append(node);
  parent.append(label);
  return node;
}
function select(parent, title, items, value) {
  const label = el("label", title),
    node = el("select");
  for (const [id, name] of items) node.add(new Option(name, id));
  node.value = value ?? "";
  label.append(node);
  parent.append(label);
  return node;
}
// Resolve the host's dynamic default for presentation only. Never persist its
// label as a setting; saved presets continue to follow server configuration.
function displayed(field, value) {
  return field?.type === "select" && value === field.default && field.defaultLabel
    ? field.defaultLabel : value;
}
function inherited(value) {
  const text = typeof value === "boolean" ? (value ? "有効" : "無効")
    : Array.isArray(value) ? value.join(", ") || "なし"
    : value === "" ? "空文字" : value ?? "未指定";
  return "継承 (" + text + ")";
}

// Preview the layers before this editor's overrides, in workspace.resolve order.
function inheritance(catalog, state, layers, presetId) {
  const presets = [...(catalog.presets ?? []), ...state.presets];
  const result = {
    model: catalog.models[0]?.id,
    values: new Map(),
    tools: new Map(),
    instructions: new Map(state.instructions.map(i => [i.id, i.enabled])),
    memory: true,
    history: true,
    extraction: catalog.extraction?.defaultModel ?? false,
  };
  function apply(layer) {
    if (!layer) return;
    if (layer.model && layer.model !== result.model) {
      result.model = layer.model;
      result.values.clear();
    }
    for (const key of ["tools", "instructions", "values"])
      for (const [id, value] of Object.entries(layer[key] ?? {}))
        result[key].set(id, value);
    for (const key of ["memory", "history", "extraction"])
      result[key] = layer[key] ?? result[key];
  }
  for (const layer of [...layers, { preset: presetId }]) {
    if (layer.preset) apply(presets.find(p => p.id === layer.preset)?.settings);
    apply(layer);
  }
  return result;
}
function tri(parent, title, value, preview) {
  const node = select(
    parent,
    title,
    [
      ["", "継承"],
      ["true", "有効"],
      ["false", "無効"],
    ],
    value,
  );
  preview(node);
  return () => (node.value === "" ? undefined : node.value === "true");
}
export function organizer(request, selectChat, current, temporary) {
  let data,
    folder = null,
    once;
  const panel = $("#organizer"),
    modal = el("dialog"),
    box = el("div");
  modal.id = "preferences";
  box.id = "editor";
  const close = button("閉じる", () => modal.close());
  close.id = "dismiss";
  modal.append(close, box);
  const state = () => data.state;
  function group(id) {
    return state().groups.find((g) => g.id === id);
  }
  function path(id) {
    const result = [];
    while (id && result.length <= state().groups.length) {
      const g = group(id);
      if (!g) break;
      result.push(g);
      id = g.parent;
    }
    return result.reverse();
  }
  function browse(id) {
    folder = id;
    once = undefined;
    selectChat("");
  }
  function render() {
    if (!data) return;
    if (!group(folder)) folder = null;
    const chat = current();
    const here = group(folder);
    const crumbs = el("div");
    crumbs.append(button("すべて", () => browse(null)));
    for (const g of path(folder))
      crumbs.append(
        el("span", " / "),
        button(g.name, () => browse(g.id)),
      );
    const controls = el("div");
    controls.append(
      button("＋ グループ", () => edit("group")),
      button("設定", manage),
    );
    if (here) controls.append(button("編集", () => edit("group", here)));
    panel.replaceChildren(crumbs, controls);
    for (const g of state().groups.filter((g) => g.parent === folder)) {
      const entry = button("›  " + g.name, () => browse(g.id));
      entry.className = "folder";
      panel.append(entry);
    }
    const active = $("#chat-options");
    active.replaceChildren();
    if (chat && !chat.temporary)
      active.append(
        button("会話設定", () =>
          edit("chat", {
            id: chat.id,
            parent: chat.chat?.group ?? null,
            settings: chat.chat?.settings ?? {},
          }),
        ),
      );
    active.append(
      button(once ? "今回の指定あり" : "モデル・実行設定", () =>
        edit("once", { settings: once ?? {} }),
      ),
    );
    const pin = state().pinned;
    if (pin) {
      const name =
        data.catalog.models.find((m) => m.id === pin.model)?.name ?? pin.model;
      const fields = data.catalog.models.find((m) => m.id === pin.model)?.fields;
      const values = Object.entries(pin.values ?? {})
        .map(([key, value]) => displayed(fields?.[key], value)).join(" · ");
      active.append(
        button(
          [name, values, "維持を解除"].filter(Boolean).join(" · "),
          async () => {
            try {
              if (
                !(
                  await request("/workspace", {
                    kind: "pin",
                    remove: true,
                    revision: state().revision,
                  })
                ).ok
              )
                throw Error();
            } catch {
              $("#error").textContent =
                "解除できません。再接続して再試行してください。";
            }
          },
        ),
      );
    }
    if (once)
      active.append(
        button("解除", () => {
          once = undefined;
          render();
        }),
      );
  }
  function open(title) {
    box.onchange = null;
    box.replaceChildren(el("h2", title));
    if (!modal.isConnected) document.body.append(modal);
    if (!modal.open) modal.showModal();
    box.scrollTop = 0;
  }
  function manage() {
    open("設定");
    box.append(
      button("個人の既定値", () =>
        edit("defaults", { settings: state().defaults }),
      ),
    );
    for (const [kind, name, items] of [
      ["preset", "プリセット", state().presets],
      ["instruction", "カスタム指示", state().instructions],
    ]) {
      box.append(
        el("h3", name),
        button("＋ " + name, () => edit(kind)),
      );
      for (const item of items) {
        const row = el("div");
        row.append(
          button(item.name, () => edit(kind, item)),
          button("複製", () =>
            edit(kind, {
              ...item,
              id: undefined,
              name: item.name + " のコピー",
            }),
          ),
        );
        box.append(row);
      }
    }
    for (const item of data.catalog.presets ?? [])
      box.append(
        button("ホスト版を複製 · " + item.name, () =>
          edit("preset", { ...item, id: undefined }),
        ),
      );
  }
  function edit(kind, item = {}) {
    const revision = state().revision;
    const s = item.settings ?? {},
      catalog = data.catalog;
    open(
      {
        group: "グループ",
        chat: "会話設定",
        once: "モデル・実行設定",
        defaults: "個人の既定値",
        preset: "プリセット",
        instruction: "カスタム指示",
      }[kind],
    );
    const name = ["group", "preset", "instruction"].includes(kind)
      ? field(box, "名前", "text", item.name)
      : null;
    const parent = ["group", "chat"].includes(kind)
      ? select(
          box,
          "所属グループ",
          [
            ["", "ルート"],
            ...state()
              .groups.filter((g) => !path(g.id).some((x) => x.id === item.id))
              .map((g) => [
                g.id,
                path(g.id)
                  .map((x) => x.name)
                  .join(" / "),
              ]),
          ],
          item.id ? item.parent : folder,
        )
      : null;
    const read = [];
    if (kind === "group") {
      box.append(el("h3", "所属先の境界"));
      for (const [key, label] of [
        ["memory", "記憶"],
        ["history", "履歴"],
      ]) {
        const outside = field(
          box,
          label + " · 外部を参照",
          "checkbox",
          item.policy?.[key]?.readOutside ?? true,
        );
        const inside = field(
          box,
          label + " · 外部からの参照を許可",
          "checkbox",
          item.policy?.[key]?.allowOutsideRead ?? true,
        );
        read.push((body) => {
          body.policy ??= {};
          body.policy[key] = {
            readOutside: outside.checked,
            allowOutsideRead: inside.checked,
          };
        });
      }
      box.append(
        el("small", "利用先のホストが Scope と接続した場合に適用されます。"),
      );
    }
    const source = el("details");
    if (["chat", "once", "group"].includes(kind)) box.append(source);
    function layers() {
      const list = [["ホスト", catalog.defaults ?? {}]];
      if (kind !== "defaults") list.push(["個人", state().defaults]);
      const target = kind === "once" ? current()?.chat?.group ?? folder : parent?.value;
      for (const g of path(target)) list.push([g.name, g.settings]);
      if (kind === "once") {
        if (current()?.chat) list.push(["会話", current().chat.settings]);
        if (state().pinned) list.push(["維持中", state().pinned]);
      }
      source.replaceChildren(el("summary", "継承元を確認"));
      for (const [name, layer] of list) {
        const preset = [...(catalog.presets ?? []), ...state().presets].find(
          (p) => p.id === layer.preset,
        );
        const model = catalog.models.find(
          (m) => m.id === (layer.model ?? preset?.settings.model),
        );
        source.append(el("p", [name, preset?.name, model?.name].filter(Boolean).join(" · ")));
      }
      return list.map(([, layer]) => layer);
    }
    if (kind === "instruction") {
      const text = field(box, "本文", "textarea", item.text),
        enabled = field(box, "有効", "checkbox", item.enabled ?? true),
        order = field(
          box,
          "表示順",
          "number",
          item.order ?? state().instructions.length,
        );
      read.push((body) =>
        Object.assign(body, {
          text: text.value,
          enabled: enabled.checked,
          order: order.valueAsNumber,
        }),
      );
    } else {
      const presets = [...(catalog.presets ?? []), ...state().presets];
      const hints = [], fieldHints = [];
      function hint(node, get, list = hints) {
        list.push(base => { node.options[0].text = inherited(get(base)); });
      }
      let preset;
      if (kind === "preset")
        box.append(el("small", "継承は個人の既定値を基準にした例です。適用先により変わります。"));
      else {
        preset = select(
          box,
          "プリセット",
          [["", "指定なし"], ...presets.map((p) => [p.id, p.name])],
          s.preset,
        );
        read.push(({ settings }) => {
          if (preset.value) settings.preset = preset.value;
        });
      }
      const model = select(
        box,
        "モデル",
        [["", "継承"], ...catalog.models.map((m) => [m.id, m.name])],
        s.model,
      );
      const modelName = id => catalog.models.find(m => m.id === id)?.name ?? id;
      hint(model, base => modelName(base.model));
      const summary = el("small");
      box.append(summary);
      hints.push(base => {
        const chosen = catalog.models.find(m => m.id === base.model);
        summary.textContent = model.value ? "" : Object.entries(chosen?.fields ?? {})
          .map(([key, f]) => f.name + " " + inherited(displayed(f, base.values.get(key) ?? f.default)))
          .join(" · ");
        summary.hidden = !summary.textContent;
      });
      const config = el("div");
      box.append(config);
      let fields = [];
      function configure() {
        config.replaceChildren();
        fields = [];
        fieldHints.length = 0;
        const m = catalog.models.find((m) => m.id === model.value);
        for (const [key, f] of Object.entries(m?.fields ?? {})) {
          const v = s.model === model.value ? s.values?.[key] : undefined;
          const fallback = base => base.model === m.id ? base.values.get(key) ?? f.default : f.default;
          if (f.type === "boolean") {
            fields.push([key, tri(config, f.name, v, node => hint(node, fallback, fieldHints))]);
            continue;
          }
          if (f.type === "select") {
            const input = select(
              config,
              f.name,
              [["", "継承"], ...f.choices.map((x) => [x,
                x === f.default && f.defaultLabel ? "モデル設定 (" + f.defaultLabel + ")" : x])],
              v,
            );
            hint(input, base => displayed(f, fallback(base)), fieldHints);
            fields.push([key, () => input.value || undefined]);
            continue;
          }
          if (f.type === "multiSelect") {
            const active = field(
              config,
              f.name + " を指定",
              "checkbox",
              v !== undefined,
            );
            const note = el("small");
            config.append(note);
            fieldHints.push(base => { note.textContent = inherited(fallback(base)); });
            const list = f.choices.map((x) => [
              x,
              field(config, x, "checkbox", v?.includes(x)),
            ]);
            fields.push([
              key,
              () =>
                active.checked
                  ? list.filter(([, n]) => n.checked).map(([k]) => k)
                  : undefined,
            ]);
            continue;
          }
          const input = field(
            config,
            f.name,
            f.type === "number" ? "number" : "text",
            v,
          );
          fieldHints.push(base => { input.placeholder = inherited(fallback(base)); });
          if (f.type === "number") {
            input.min = f.min;
            input.max = f.max;
            input.step = "any";
          } else input.maxLength = f.maxLength;
          fields.push([
            key,
            () =>
              input.value
                ? f.type === "number"
                  ? input.valueAsNumber
                  : input.value
                : undefined,
          ]);
        }
      }
      model.onchange = () => { configure(); refresh(); };
      configure();
      const text = field(box, "追加指示", "textarea", s.text);
      function toggles(title, keys, values, get) {
        if (keys.length) box.append(el("h3", title));
        const entries = keys.map(([k, label]) => [
          k,
          tri(box, label, values?.[k], node => hint(node, base => get(base, k))),
        ]);
        return () => Object.fromEntries(entries.map(([k, get]) => [k, get()]));
      }
      const tools = toggles(
        "Tool",
        catalog.tools.map((k) => [k, k]),
        s.tools,
        (base, k) => (base.tools.get(k) ?? true) &&
          (!k.startsWith("memory_") || useMemory(base)) &&
          (k !== "history_search" || useHistory(base)),
      );
      const instructions = toggles(
        "個人の指示",
        state().instructions.map((i) => [i.id, i.name]),
        s.instructions,
        (base, k) => base.instructions.get(k),
      );
      const temp = kind === "once" && temporary();
      const memory = tri(box, "記憶を利用", s.memory, node => hint(node, b => !temp && b.memory)),
        history = tri(box, "履歴を検索", s.history, node => hint(node, b => !temp && b.history));
      const useMemory = b => !temp && (memory() ?? b.memory);
      const useHistory = b => !temp && (history() ?? b.history);
      const extraction = select(
        box,
        "記憶の自動抽出",
        [
          ["", "継承"],
          ["off", "無効"],
          ...(catalog.extraction?.models ?? []).map((id) => [
            "model:" + id,
            id,
          ]),
        ],
        s.extraction === false
          ? "off"
          : s.extraction
            ? "model:" + s.extraction
            : "",
      );
      hint(extraction, base =>
        useMemory(base) && (kind === "defaults" || state().defaults.extraction !== false) &&
        catalog.extraction?.models.includes(base.extraction) ? modelName(base.extraction) : false);
      function refresh() {
        const base = inheritance(catalog, state(), layers(), preset?.value);
        for (const render of [...hints, ...fieldHints]) render(base);
      }
      for (const input of [parent, preset]) if (input) input.onchange = refresh;
      for (const select of box.querySelectorAll("select")) select.onchange ??= refresh;
      refresh();
      read.push(({ settings }) => {
        if (extraction?.value)
          settings.extraction =
            extraction.value === "off"
              ? false
              : extraction.value.slice("model:".length);
        if (model.value) {
          settings.model = model.value;
          settings.values = Object.fromEntries(
            fields.map(([k, get]) => [k, get()]),
          );
        }
        Object.assign(settings, {
          tools: tools(),
          instructions: instructions(),
          text: text.value,
          memory: memory(),
          history: history(),
        });
      });
    }
    const keep =
      kind === "once"
        ? field(box, "解除するまで維持（推論設定を含む）", "checkbox", false)
        : null;
    if (keep)
      box.append(
        el(
          "small",
          "新しい会話にも適用します。Tool と指示の変更は今回だけです。",
        ),
      );
    const error = el("p");
    error.setAttribute("role", "alert");
    box.append(error);
    async function submit(remove) {
      const body = {
        revision,
        kind,
        id: item.id,
        name: name?.value,
        parent: parent?.value || null,
        settings: {},
        remove,
      };
      if (remove && !confirm("削除しますか？ 使用中の項目は削除できません。"))
        return;
      if (!remove) for (const fn of read) fn(body);
      if (kind === "once") {
        if (keep?.checked) {
          const { model, values } = body.settings;
          if (!model) {
            error.textContent = "維持するモデルを選択してください。";
            return;
          }
          try {
            if (
              !(
                await request("/workspace", {
                  revision,
                  kind: "pin",
                  settings: { model, values },
                })
              ).ok
            )
              throw Error();
          } catch {
            error.textContent =
              "維持できません。選択内容を確認して設定を開き直してください。";
            return;
          }
        }
        once = JSON.parse(JSON.stringify(body.settings));
        if (keep?.checked) {
          delete once.model;
          delete once.values;
          if (
            !once.preset &&
            !once.text &&
            !Object.keys(once.tools).length &&
            !Object.keys(once.instructions).length &&
            once.history === undefined &&
            once.extraction === undefined &&
            once.memory === undefined
          )
            once = undefined;
        }
        modal.close();
        render();
        return;
      }
      if (!remove && parent && item.id && body.parent !== item.parent) {
        if (
          !confirm(
            "移動すると継承設定や履歴の公開範囲が変わる場合があります。保存済みの記憶は元の場所に残ります。移動しますか？",
          )
        )
          return;
        body.confirm = true;
      }
      try {
        const response = await request("/workspace", body);
        if (!response.ok) throw Error();
        if (parent && kind === "chat") folder = body.parent;
        modal.close();
        selectChat(current()?.id ?? "");
      } catch {
        error.textContent =
          "保存できません。入力値、参照先、実行状態を確認して設定を開き直してください。";
      }
    }
    if (item.id && kind !== "chat")
      box.append(button("削除", () => submit(true)));
    const save = button(kind === "once" ? "適用" : "保存", () => submit(false));
    save.className = "apply";
    box.append(save);
  }

  return {
    restore() {
      folder = current()?.chat?.group ?? null;
    },
    update(value) {
      data = value;
      render();
    },
    render,
    filter: (chats) =>
      data ? chats.filter((c) => (c.chat?.group ?? null) === folder) : chats,
    payload: () => (data ? { group: folder, once } : {}),
    reset() {
      once = undefined;
    },
  };
}
