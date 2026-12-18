import { marked } from "./marked.js";

// Only construct known elements. Never interpret model HTML or load its media.
function render(parent, tokens, depth = 0) {
  if (depth > 48) throw new RangeError("Markdown nesting");
  for (const t of tokens) {
    const add = (tag, target = parent) => target.appendChild(document.createElement(tag));
    const children = (node, items = t.tokens) => render(node, items, depth + 1);
    switch (t.type) {
      case "space": break;
      case "br": case "hr": add(t.type); break;
      case "paragraph": children(add("p")); break;
      case "heading": children(add("h" + Math.min(6, t.depth + 1))); break;
      case "strong": case "em": case "del": case "blockquote":
        children(add(t.type)); break;
      case "codespan": add("code").textContent = t.text; break;
      case "code": {
        const pre = add("pre");
        add("code", pre).textContent = t.text;
        pre.tabIndex = 0;
        break;
      }
      case "link": {
        const url = URL.parse(t.href);
        if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) {
          children(parent);
          break;
        }
        const a = add("a");
        a.href = url.href;
        a.title = url.href;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        children(a);
        break;
      }
      case "image": parent.append(t.text || t.raw); break;
      case "list": {
        const list = add(t.ordered ? "ol" : "ul");
        if (t.ordered) list.start = t.start;
        for (const item of t.items) {
          const li = add("li", list);
          if (item.task) li.append(item.checked ? "☑ " : "☐ ");
          children(li, item.tokens);
        }
        break;
      }
      case "table": {
        const wrap = add("div");
        wrap.className = "md-table";
        wrap.tabIndex = 0;
        const table = add("table", wrap);
        function row(section, cells, tag) {
          const tr = add("tr", section);
          cells.forEach((cell, i) => {
            const el = add(tag, tr);
            if (tag === "th") el.scope = "col";
            if (t.align[i]) el.className = "align-" + t.align[i];
            children(el, cell.tokens);
          });
        }
        row(add("thead", table), t.header, "th");
        const body = add("tbody", table);
        for (const cells of t.rows) row(body, cells, "td");
        break;
      }
      case "text":
        if (t.tokens) children(parent);
        else parent.append(t.text);
        break;
      case "escape": parent.append(t.text); break;
      case "checkbox": break;
      default: parent.append(t.raw);
    }
  }
}

export function markdown(node, source) {
  node.classList.add("md");
  try {
    if (source.length > 100000) throw new RangeError("Long message");
    const result = document.createDocumentFragment();
    render(result, marked.lexer(source, { gfm: true, breaks: true }));
    node.replaceChildren(result);
  } catch {
    node.replaceChildren(document.createTextNode(source));
  }
  return node;
}
