const labels = {
  calls: "モデル要求",
  input: "入力トークン",
  output: "出力トークン",
  tokens: "合計トークン",
  cost: "確定原価",
  points: "消費ポイント",
  tools: "Tool 実行",
  completed: "成功",
  failed: "失敗",
  cancelled: "取消",
  model: "モデル",
  provider: "Provider",
  interfaceId: "Interface",
  purpose: "用途",
  trigger: "起動経路",
};
function node(tag, text) {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  return e;
}
export function reports(root, load, names) {
  let query = {},
    seq = 0;
  async function refresh() {
    const id = ++seq;
    try {
      const { report: r, rows } = await load(query);
      if (id !== seq) return;
      const current = r.current;
      function update(change) {
        query = { ...query, ...change };
        refresh();
      }
      function button(text, change) {
        const el = node("button", text);
        el.type = "button";
        el.onclick = () => update(change);
        return el;
      }
      const month = node("input");
      month.type = "month";
      month.value = r.period === "all" ? "" : r.period;
      month.setAttribute("aria-label", "対象月");
      month.onchange = () => {
        if (month.value) update({ month: month.value });
      };
      const by = node("select");
      by.setAttribute("aria-label", "内訳");
      by.add(new Option("内訳を選択", ""));
      for (const k of r.axes) by.add(new Option(labels[k], k));
      by.value = query.by ?? "";
      by.onchange = () => update({ by: by.value || undefined });
      const previous = new Date(current + "-01T00:00:00Z");
      previous.setUTCMonth(previous.getUTCMonth() - 1);
      const controls = node("div");
      controls.className = "report-controls";
      controls.append(
        button("当月", { month: current }),
        button("前月", { month: previous.toISOString().slice(0, 7) }),
        button("累計", { month: "all" }),
        month,
      );
      if (r.axes.length) controls.append(by);
      for (const [k, v] of Object.entries(query.filter ?? {})) {
        const filter = { ...query.filter };
        delete filter[k];
        controls.append(button(labels[k] + " · " + v + " ×", { filter }));
      }
      root.replaceChildren(
        controls,
        node(
          "small",
          (r.period === "all" ? "累計" : r.period) + " · " + r.timezone,
        ),
      );
      if (r.incomplete)
        root.append(
          node(
            "p",
            "集約済みの明細があります。復元できない内訳は表示されません。",
          ),
        );
      const fmt = (v) => v.toLocaleString("ja-JP");
      const label = (k) =>
        [
          labels[k],
          k === "cost" ? r.costUnit : k === "points" ? r.pointUnit : "",
        ]
          .filter(Boolean)
          .join(" · ");
      const fields = Object.keys(r.total).filter((k) => !k.endsWith("Missing"));
      const grid = node("div");
      grid.className = "usage-cards";
      function value(v, k) {
        if (v[k] === undefined) return "—";
        return (
          fmt(v[k]) +
          (v[k + "Missing"]
            ? "（未確定 " + fmt(v[k + "Missing"]) + " 件）"
            : "")
        );
      }
      for (const k of fields) {
        const card = node("div");
        card.append(node("small", label(k)), node("strong", value(r.total, k)));
        grid.append(card);
      }
      root.append(grid);
      for (const l of r.limits ?? [])
        root.append(
          node(
            "p",
            label(l.metric) +
              " · " +
              l.period +
              "　残り " +
              fmt(l.remaining) +
              " / " +
              fmt(l.maximum),
          ),
        );
      function table(title, items, drill) {
        if (!items?.length || !fields.length) return;
        const wrap = node("div"),
          t = node("table"),
          head = node("tr");
        wrap.className = "usage-scroll";
        head.append(
          node("th", title),
          ...fields.map((k) => node("th", label(k))),
        );
        t.append(head);
        for (const item of items) {
          const tr = node("tr"),
            cell = node("td");
          if (drill && item.key !== null)
            cell.append(
              button(item.key, {
                filter: { ...query.filter, [query.by]: item.key },
              }),
            );
          else
            cell.textContent = drill
              ? "未分類"
              : (names.get(item.id) ?? "削除済み");
          tr.append(
            cell,
            ...fields.map((k) => node("td", value(item.values, k))),
          );
          t.append(tr);
        }
        wrap.append(t);
        root.append(wrap);
      }
      table(labels[query.by], r.groups, true);
      table("利用者", rows, false);
    } catch {
      if (id === seq) root.replaceChildren(node("p", "統計を取得できません。"));
    }
  }
  return refresh();
}
