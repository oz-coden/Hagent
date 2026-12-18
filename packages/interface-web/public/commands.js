import { reports } from "./reports.js";
export function commands({
  $,
  select,
  element,
  input,
  request,
  chats,
  current,
  workspace,
  cancel,
  active,
  response,
  statusLabel,
  changeHistory,
}) {
  const panel = element("dialog"),
    menu = element("div"),
    side = element("section"),
    feed = element("div"),
    question = element("textarea"),
    ring = element("button");
  panel.id = "command-panel";
  menu.id = "slash-menu";
  side.id = "side-panel";
  side.hidden = true;
  ring.id = "context-window";
  question.placeholder = "追加の質問";
  question.rows = 2;
  document.body.append(side);
  panel.onclose = () => panel.remove();
  input.before(menu);
  let options = {},
    index = 0,
    literal = false,
    version = 0,
    timer,
    sideId,
    first;
  const error = () => {
    $("#error").textContent =
      "操作できません。会話の状態と設定を確認してください。";
    if (panel.open)
      panel.append(
        element("p", "操作できません。入力と権限を確認してください。"),
      );
  };
  function button(label, fn) {
    const node = element("button", label);
    node.type = "button";
    node.onclick = async () => {
      node.disabled = true;
      try {
        await fn();
      } catch {
        error();
      } finally {
        node.disabled = false;
      }
    };
    return node;
  }
  async function send(body) {
    const res = await request("/command", body);
    if (!res.ok) throw Error();
    return res.json();
  }
  function open(title, ...nodes) {
    panel.replaceChildren(
      button("閉じる", () => panel.close()),
      element("h2", title),
      ...nodes,
    );
    if (!panel.open) {
      document.body.append(panel);
      panel.showModal();
    }
  }
  const resources = {
    history: "過去の会話",
    memory: "個人記憶",
    instructions: "個人指示",
    preset: "プリセット",
  };
  function home() {
    const id = current();
    if (id === "temp" || chats.get(id)?.temporary) throw Error();
    return {
      conversationId: chats.get(id)?.id,
      group: workspace.payload().group,
    };
  }
  function visibility() {
    $("#usage").hidden = !options.usage;
    const hidden =
      !options.sharing ||
      current() === "temp" ||
      chats.get(current())?.temporary;
    $("#sharing").hidden = $("#find-all").hidden = !!hidden;
  }
  async function usage() {
    const root = element("div");
    open("利用統計", root);
    await reports(root, async (query) => ({
      report: await send({ action: "usage", query }),
    }));
  }
  async function sharing() {
    const base = home(),
      { from, rows } = await send({ ...base, action: "sharing" });
    const names = {
      manual: "本人が探す",
      agent: "Agent が検索",
      automatic: "自動で使う",
    };
    open(
      "共有設定",
      element(
        "p",
        "使う場所 · " + (rows.find((r) => r.scope === from)?.name ?? from),
      ),
      element(
        "small",
        "参照先ごとに設定します。逆方向と書き込みの権限は変わりません。",
      ),
    );
    for (const r of rows) {
      const row = element("section");
      row.append(
        element("strong", r.name + " · " + resources[r.resource]),
        element("br"),
      );
      function check(label, checked, disabled) {
        const box = element("input");
        box.type = "checkbox";
        box.checked = checked;
        box.disabled = disabled;
        const l = element("label");
        l.append(box, label);
        row.append(l);
        return box;
      }
      const choices = Object.entries(names).map(([k, n]) => [
        k,
        check(n, r.effective.includes(k), !r.allowed.includes(k)),
      ]);
      const earlier =
        r.prelink &&
        check("連携前の本人の記憶も含める", r.includeEarlier, false);
      if (r.allowed.length < choices.length)
        row.append(
          element("small", "選択できない項目はホストまたは所属先の制限です。"),
        );
      if (r.allowed.length)
        row.append(
          button("保存", async () => {
            const uses = choices.filter(([, e]) => e.checked).map(([k]) => k);
            await send({
              ...base,
              action: "sharing",
              scope: r.scope,
              resource: r.resource,
              from,
              binding: r.binding,
              value: { uses, prelink: !!earlier?.checked },
            });
            row.append(element("small", "保存しました"));
          }),
        );
      panel.append(row);
    }
  }
  async function findAll(query = "") {
    const base = home(),
      { rows } = await send({ ...base, action: "sharing" });
    const field = element("input"),
      scope = element("select"),
      start = element("input"),
      end = element("input"),
      hits = element("div");
    hits.className = "hits";
    field.placeholder = "検索語";
    field.value = query;
    scope.add(new Option("すべての会話", ""));
    const choices = rows.filter((r) => r.effective.includes("manual"));
    for (const [i, r] of choices.entries())
      scope.add(
        new Option(
          [r.interfaceId, r.name, resources[r.resource]].join(" · "),
          String(i),
        ),
      );
    start.type = end.type = "date";
    start.setAttribute("aria-label", "開始日");
    end.setAttribute("aria-label", "終了日");
    let seq = 0;
    async function load() {
      const id = ++seq;
      const source = scope.value === "" ? null : choices[+scope.value];
      const until = end.value && new Date(end.value + "T00:00:00");
      if (until) until.setDate(until.getDate() + 1);
      hits.replaceChildren();
      const result = await send({
        ...base,
        action: "find",
        query: field.value,
        scope: source?.scope,
        resource: source?.resource,
        start: start.value ? +new Date(start.value + "T00:00:00") : undefined,
        end: until ? +until : undefined,
      });
      if (seq !== id) return;
      for (const h of result.hits) {
        const row = button(h.text, async () => {
          try {
            const full = await send({
              ...base,
              action: "open-hit",
              id: h.id,
              conversation: h.conversationId,
              scope: h.scope,
              resource: h.resource,
            });
            if (full.conversationId) {
              const chat = chats.get(full.conversationId),
                i = chat?.tasks.findIndex((t) => t.id === h.id && !t.excluded);
              if (!(i >= 0)) throw Error();
              panel.close();
              select(chat.id);
              workspace.restore();
              workspace.render();
              $("#timeline").children[i]?.scrollIntoView();
            } else open(resources[h.resource], element("pre", full.text));
          } catch {
            hits.replaceChildren();
            error();
          }
        });
        row.prepend(
          element(
            "small",
            (choices.find((r) => r.scope === h.scope)?.name ?? "") +
              " · " +
              new Date(h.at).toLocaleString(),
          ),
        );
        hits.append(row);
      }
      if (!result.hits.length)
        hits.append(element("p", "一致する記録がありません。"));
    }
    open(
      "横断検索",
      field,
      scope,
      element("small", "開始日 〜 終了日"),
      start,
      end,
      button("検索", load),
      hits,
    );
    field.onkeydown = (e) => {
      if (!e.isComposing && e.key === "Enter") load().catch(error);
    };
    field.focus();
    await load();
  }
  $("#usage").onclick = () => usage().catch(error);
  $("#sharing").onclick = () => sharing().catch(error);
  $("#find-all").onclick = () => findAll().catch(error);

  function rename(chat) {
    if (!chat) return;
    const field = element("input");
    field.maxLength = 120;
    field.setAttribute("aria-label", "新しいタイトル");
    field.value = (chat.title ?? chat.tasks.find(t => !t.excluded)?.prompt ?? "")
      .split("\n")[0].slice(0, 120);
    const save = button("保存", async () => {
      if (!field.value.trim()) { field.focus(); return; }
      await send({ action: "rename", conversationId: chat.id, title: field.value.trim() });
      panel.close();
    });
    field.onkeydown = e => {
      if (!e.isComposing && e.key === "Enter") { e.preventDefault(); save.click(); }
    };
    open("タイトルを変更", field, save);
    field.select();
  }
  $("#rename").onclick = () => rename(chats.get(current()));

  function catalog() {
    const chat = chats.get(current());
    const entries = [
      ["new", "新しい会話"],
      ["temp", "一時チャット"],
      ["btw", "サイドで質問"],
      ["help", "コマンド一覧"],
    ];
    if (!$("#memories").hidden) entries.push(["memory", "記憶を管理"]);
    if (options.context && ring.isConnected)
      entries.push(["context", "コンテキスト使用量"]);
    if (options.usage) entries.push(["usage", "利用統計"]);
    if (options.sharing && current() !== "temp" && !chat?.temporary)
      entries.push(["find", "過去の会話を横断検索"], ["sharing", "共有設定"]);
    if (options.schedule) entries.push(["schedule", "予約を管理"]);
    if ($("#chat-options").querySelector("button:not(#context-window)"))
      entries.push(["model", "モデル・実行設定"]);
    if (chat) {
      entries.push(["rename", "タイトルを変更"], ["search", "会話内を検索"]);
      if (options.context && ring.dataset.compact === "yes")
        entries.push(["compact", "履歴を要約"]);
      if (
        !chat.tasks.some(active) &&
        chat.tasks.some((t) => !t.excluded && t.status === "completed")
      )
        entries.push(
          ["clear", "履歴をクリア"],
          ["branch", "回答から分岐"],
          ["rewind", "回答まで戻す"],
        );
    }
    for (const c of options.custom ?? []) entries.push([c.name, c.description]);
    return entries;
  }
  function suggest() {
    menu.replaceChildren();
    if (literal || !input.value.startsWith("/") || /\s/.test(input.value))
      return;
    const matches = catalog().filter(([name]) =>
      name.startsWith(input.value.slice(1)),
    );
    if (index >= matches.length) index = 0;
    matches.forEach(([name, hint], i) => {
      const item = button("/" + name + "　" + hint, () => {
        input.value = "/" + name + " ";
        menu.replaceChildren();
        input.focus();
      });
      item.setAttribute("aria-current", String(i === index));
      menu.append(item);
    });
    menu.append(
      button("本文として送信", () => {
        literal = true;
        menu.replaceChildren();
        input.closest("form").requestSubmit();
      }),
    );
  }
  input.addEventListener("keydown", (e) => {
    if (e.isComposing || e.ctrlKey || e.metaKey || !menu.children.length)
      return;
    const count = menu.children.length - 1;
    if (e.key === "Escape") {
      menu.replaceChildren();
      return;
    }
    if (!count) return;
    if (["ArrowDown", "ArrowUp"].includes(e.key)) {
      e.preventDefault();
      index = (index + (e.key === "ArrowDown" ? 1 : -1) + count) % count;
      suggest();
      menu.children[index].scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      menu.children[index].click();
    }
  });
  function base() {
    const id = current();
    return {
      ...workspace.payload(),
      conversationId: chats.get(id)?.id,
      temporary: id === "temp",
    };
  }
  function draft() {
    return !literal && input.value.startsWith("/") ? "" : input.value;
  }
  async function estimate(scope) {
    const stats = await send({ ...scope, action: "context" });
    const file = $("#document").files[0];
    if ((draft() || file) && stats.draftBytesPerToken > 0) {
      const added = Math.ceil(
        (new TextEncoder().encode(draft()).length + (file?.size ?? 0)) / stats.draftBytesPerToken,
      );
      stats.conversation += added;
      stats.used += added;
    }
    return stats;
  }
  function refresh() {
    visibility();
    clearTimeout(timer);
    const seq = ++version;
    if (!options.context) return;
    $("#chat-options").append(ring);
    timer = setTimeout(async () => {
      try {
        const stats = await estimate(base());
        if (seq !== version) return;
        const ratio = stats.budget ? stats.used / stats.budget : 0,
          canvas = element("canvas");
        canvas.width = canvas.height = 44;
        const ctx = canvas.getContext("2d");
        ctx.lineWidth = 7;
        for (const [portion, color] of [
          [1, "#d8e5df"],
          [Math.min(1, ratio), ratio >= 1 ? "#bb5231" : "#115e4b"],
          [stats.budget ? Math.min(1, stats.overhead / stats.budget) : 0, "#5996c5"],
        ]) {
          if (!portion) continue;
          ctx.beginPath();
          ctx.arc(22, 22, 17, -Math.PI / 2, Math.PI * (2 * portion - 0.5));
          ctx.strokeStyle = color;
          ctx.stroke();
        }
        ring.replaceChildren(
          canvas,
          stats.budget ? Math.round(ratio * 100) + "%" : stats.used + " tokens",
        );
        ring.title = "Context Window · 次回入力の推定";
        ring.dataset.compact = stats.label ? "yes" : "no";
        ring.onclick = () => context().catch(error);
        suggest();
      } catch {
        if (seq === version) {
          ring.remove();
          delete ring.dataset.compact;
        }
      }
    }, 180);
  }
  async function context(requireCompact = false) {
    const scope = base(),
      id = scope.conversationId,
      lastTaskId = chats.get(id)?.tasks.at(-1)?.id;
    const s = await estimate(scope);
    if (scope.conversationId !== base().conversationId) return;
    if (requireCompact && !s.label) {
      open("この会話では圧縮を利用できません");
      return;
    }
    const fmt = (n) => n < 1000 ? String(n) :
      (n / 1000).toLocaleString("en-US", { maximumFractionDigits: 1 }) + "K";
    const lines = [
      s.model + " · 次回入力の推定",
      s.budget
        ? Math.round((s.used / s.budget) * 100) +
          "% used - " +
          fmt(s.used) +
          " of " +
          fmt(s.budget) +
          " tokens"
        : fmt(s.used) + " tokens · 上限不明",
      "Instructions and tools　" + fmt(s.overhead),
      "Conversation　" + fmt(s.conversation),
    ];
    if (s.budget) lines.push("Free　" + fmt(Math.max(0, s.budget - s.used)));
    if (s.budget && s.used > s.budget)
      lines.push("超過　" + fmt(s.used - s.budget));
    if (draft() && !s.draftBytesPerToken)
      lines.push("下書きは推定に含みません");
    if (s.label) lines.push("直近 " + s.keep + " ターンを残して古い発言を要約");
    if (s.last)
      lines.push(
        "前回の入力実測 (" + s.last.model + ")　" + fmt(s.last.tokens),
      );
    if (s.end) lines.push("要約済み · 先頭 " + s.end + " メッセージ");
    if ($("#image").files.length) lines.push("今回の画像は推定に含みません");
    const detail = element("div", undefined, "context-detail");
    detail.append(element("small", lines[0]), element("strong", lines[1]));
    for (const line of lines.slice(2)) {
      const [label, amount] = line.split("　");
      if (["Conversation", "Free", "Instructions and tools"].includes(label)) {
        const row = element("div", label);
        row.append(element("b", amount));
        detail.append(row);
      } else detail.append(element("small", line));
    }
    open("Context Window", detail);
    if (!id) return;
    if (s.auto) {
      const choice = element("select");
      choice.add(
        new Option("継承 (" + (s.auto.enabled ? "有効" : "無効") + ")", ""),
      );
      choice.add(new Option("有効", "true"));
      choice.add(new Option("無効", "false"));
      choice.value = String(s.override ?? "");
      choice.onchange = async () => {
        try {
          await send({
            ...scope,
            action: "auto",
            enabled: choice.value === "" ? null : choice.value === "true",
          });
        } catch {
          choice.value = String(s.override ?? "");
          error();
        }
      };
      panel.append(
        element(
          "p",
          "この会話の自動圧縮 · 開始 " +
            s.auto.start * 100 +
            "% / 目標 " +
            s.auto.target * 100 +
            "%",
        ),
        choice,
      );
    }
    if (s.label)
      panel.append(
        element("p", s.label),
        button("今すぐ圧縮", async () => {
          const cancel = button("圧縮を中止", () =>
            send({ ...scope, action: "cancel-compact" }),
          );
          panel.append(cancel);
          const r = await send({
            ...scope,
            action: "compact",
            model: s.model,
            lastTaskId,
          }).finally(() => cancel.remove());
          if (!panel.open || current() !== id) return;
          panel.append(
            element(
              "p",
              r.before
                ? r.before + " → " + r.after + " tokens"
                : "削減できる履歴がありません。",
            ),
          );
          refresh();
        }),
      );
    if (s.end)
      panel.append(
        button("要約を解除", async () => {
          await send({ ...scope, action: "restore" });
          panel.close();
          refresh();
        }),
      );
  }
  let sideTimer;
  function updateSide() {
    if (!sideId || sideTimer) return;
    sideTimer = setTimeout(() => {
      sideTimer = undefined;
      paintSide();
    }, 80);
  }
  function paintSide() {
    if (!sideId) return;
    const chat = chats.get(sideId);
    if (!chat) return;
    const start = chat.tasks.findIndex((t) => t.id === first);
    if (start < 0) return;
    feed.replaceChildren();
    for (const t of chat.tasks.slice(start)) {
      feed.append(
        element("b", t.prompt),
        t.turns.length ? response(t, "side") : element("div", t.status),
      );
      if (t.status === "limited") feed.append(element("b", statusLabel(t)));
      if (active(t)) feed.append(button("停止", () => cancel(chat.id, t.id)));
    }
    feed.scrollTop = feed.scrollHeight;
  }
  side.append(
    button("閉じる", () => {
      side.hidden = true;
      sideId = undefined;
    }),
    element("h3", "サイドチャット · 一時"),
    feed,
    question,
    button("質問する", async () => {
      if (!question.value.trim()) return;
      const res = await request("/tasks", {
        conversationId: sideId,
        prompt: question.value,
        temporary: true,
      });
      if (!res.ok) throw Error();
      question.value = "";
    }),
  );
  async function run(text) {
    const [name] = text.slice(1).split(/\s/),
      args = text.slice(name.length + 1).trim();
    const chat = chats.get(current());
    // The usage ring is debounced. Direct commands use the live policy.
    if (options.context && (name === "context" || (name === "compact" && chat))) {
      await context(name === "compact");
      return true;
    }
    if (!catalog().some(([n]) => n === name)) {
      open(
        "未登録または利用できないコマンド",
        button("本文として送信", () => {
          panel.close();
          literal = true;
          input.closest("form").requestSubmit();
        }),
      );
      return false;
    }
    if (name === "new" || name === "temp") {
      input.value = "";
      select(name === "new" ? "" : "temp");
    } else if (name === "memory") $("#memories").click();
    else if (name === "rename") rename(chat);
    else if (name === "usage") await usage();
    else if (name === "sharing") await sharing();
    else if (name === "find") await findAll(args);
    else if (name === "help")
      open(
        "コマンド",
        ...catalog().map(([n, d]) => element("p", "/" + n + "　" + d)),
      );
    else if (name === "btw") {
      if (!args) {
        $("#error").textContent = "/btw の後に質問を入力してください。";
        input.focus();
        return false;
      }
      const result = await send({
        action: "btw",
        conversationId: chat?.id,
        args,
      });
      if (chat !== undefined && current() !== chat.id) return true;
      feed.replaceChildren();
      sideId = result.conversationId;
      first = result.taskId;
      question.value = "";
      side.hidden = false;
      updateSide();
    } else if (name === "model")
      Array.from($("#chat-options").children)
        .find((n) => /モデル・実行設定|今回の指定あり/.test(n.textContent))
        ?.click();
    else if (name === "clear") await changeHistory("clear");
    else if (name === "search" || name === "rewind" || name === "branch") {
      open(name === "search" ? "会話内検索" : "回答を選択");
      const field = element("input"),
        results = element("div");
      field.value = args;
      field.placeholder = "キーワード";
      function find() {
        results.replaceChildren();
        chat.tasks.forEach((t, i) => {
          if (t.excluded || t.status !== "completed") return;
          const body = [
            t.prompt,
            ...(t.additions ?? []),
            ...t.turns.map((r) => r.text),
          ].join("\n");
          const pos = body.toLowerCase().indexOf(field.value.toLowerCase());
          if (pos < 0) return;
          results.append(
            button(body.slice(Math.max(0, pos - 30), pos + 90), () => {
              panel.close();
              if (name === "search")
                $("#timeline").children[i]?.scrollIntoView();
              else return changeHistory(name, t.id);
            }),
          );
        });
      }
      field.oninput = find;
      panel.append(field, results);
      find();
      field.focus();
    } else if (name === "schedule") await schedule(args);
    else
      open(
        "/" + name,
        element(
          "pre",
          (
            await send({
              action: "custom",
              name,
              args,
              conversationId: chat?.id,
            })
          ).text,
        ),
      );
    return true;
  }
  const reservations = $("#reservations");
  reservations.onclick = () => schedule("").catch(() => open("予約を取得できませんでした"));
  async function schedule(args) {
    const config = options.schedule;
    const call = (op, body = {}) => send({ action: "schedule", op, ...body });
    const format = (ms) => (ms ? new Date(ms).toLocaleString() : "—");
    async function list() {
      const { jobs } = await call("list");
      open(
        "予約",
        element(
          "p",
          "ブラウザを閉じてもホストの稼働中は実行されます。" +
            (config.persistent
              ? "専用ストアに保存します。"
              : "ホスト停止時に消えます。"),
        ),
        button("新しい予約", () => edit({})),
      );
      reservations.textContent = "予約・実行結果";
      for (const job of jobs.sort((a,b) => (b.latest ?? 0) - (a.latest ?? 0))) {
        const act = async (op) => {
          await call(op, { id: job.id });
          await list();
        };
        const row = element("section");
        row.append(
          element("b", job.text),
          element(
            "p",
            [job.state, "次回 " + format(job.next), job.last]
              .filter(Boolean)
              .join(" · "),
          ),
          button("変更", () => edit(job)),
        );
        if (job.results) row.append(button("実行結果", async () => {
          const { results } = await call("results", { id: job.id });
          open("実行結果", button("一覧", list), element("p", job.text));
          if (!results.length) panel.append(element("p", "まだ実行結果はありません。"));
          for (const item of results) {
            panel.append(element("b", format(item.at) + " · " + item.status));
            if (item.text) {
              const output = element("p", item.text);
              output.style.whiteSpace = "pre-wrap";
              output.style.overflowWrap = "anywhere";
              panel.append(output);
            }
          }
        }));
        if (job.state === "active")
          row.append(button("一時停止", () => act("pause")));
        if (job.state === "paused")
          row.append(button("再開", () => act("resume")));
        row.append(
          button("削除", () => {
            if (confirm("この予約を削除しますか？")) return act("delete");
          }),
        );
        panel.append(row);
      }
    }
    function edit(job) {
      const kind = element("select"),
        text = element("textarea"),
        at = element("input"),
        every = element("input"),
        cron = element("input"),
        zone = element("input"),
        key = crypto.randomUUID();
      for (const [k, v] of Object.entries(config.kinds))
        if (v)
          kind.add(
            new Option((k === "notify" ? "通知" : "Agent 実行") + " · " + v, k),
          );
      if (job.kind) { kind.value = job.kind; kind.disabled = !!job.results; }
      text.value = job.text ?? args;
      text.placeholder = "内容";
      at.type = "datetime-local";
      if (job.at) {
        const d = new Date(job.at);
        at.value = new Date(+d - d.getTimezoneOffset() * 60000)
          .toISOString()
          .slice(0, 16);
      }
      every.type = "number";
      every.min = "1";
      every.placeholder = "繰り返し間隔（分）";
      if (job.every) every.value = job.every / 60000;
      cron.placeholder = "cron（任意・5フィールド）";
      cron.value = job.cron ?? "";
      const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
      zone.value = job.timezone ?? local;
      open(
        "予約を編集",
        kind,
        text,
        element("p", "開始日時 · " + local),
        at,
        every,
        element("p", "cron 指定時は開始日時と間隔を使用しません"),
        cron,
        zone,
        button("確認へ", async () => {
          const data = {
            id: job.id,
            key,
            kind: kind.value,
            text: text.value,
            at: +new Date(at.value),
            every: every.value ? Number(every.value) * 60000 : undefined,
            cron: cron.value,
            timezone: zone.value,
          };
          const { next } = await call("preview", data);
          if (!next) throw Error();
          if (
            confirm(
              [
                kind.selectedOptions[0].text,
                text.value,
                "次回 " + format(next) + " " + local,
                cron.value
                  ? cron.value + " " + zone.value
                  : every.value
                    ? every.value + " 分ごと"
                    : "1回のみ",
                "この内容で保存しますか？",
              ].join("\n"),
            )
          ) {
            await call("save", data);
            await list();
          }
        }),
        button("一覧", list),
      );
    }
    if (args)
      edit(
        config.parse
          ? await call("parse", {
              text: args,
              timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            })
          : {},
      );
    else await list();
  }
  new MutationObserver((records) => {
    if (
      options.context &&
      !ring.isConnected &&
      records.some((r) => r.addedNodes.length)
    )
      refresh();
  }).observe($("#chat-options"), { childList: true });
  input.addEventListener("input", () => {
    literal = false;
    index = 0;
    suggest();
    refresh();
  });
  return {
    receive(event) {
      if (event.commandOptions) {
        options = event.commandOptions;
        reservations.hidden = !options.schedule;
      }
      if (event.scheduleChanged) reservations.textContent = "● 予約・実行結果（更新）";
      if (event.removed === sideId && sideId) {
        side.hidden = true;
        sideId = undefined;
      }
    },
    refresh,
    updateSide,
    reset() {
      literal = false;
      menu.replaceChildren();
    },
    matches: () => !literal && input.value.startsWith("/"),
    run,
  };
}
