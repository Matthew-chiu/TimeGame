// A small editable table saved in this browser's localStorage.
// Used by the Networking and Job Tracker pages; each page passes its own columns and filters.
//
// cfg = {
//   key:      localStorage key,
//   noun:     ["contact", "contacts"],
//   file:     CSV file name prefix,
//   fields:   [{ key, label, type: "text"|"date"|"url"|"select", options?, placeholder?, width?, link?(v), due?(v) }],
//   filters:  [{ label, test(row) }],      first one shows everything
//   blank():  values for a new row,
//   summary(rows): text for the sub bar,
// }
function Tracker(cfg) {
  const $ = (s) => document.querySelector(s);
  const el = (tag, props = {}, ...kids) => {
    const n = Object.assign(document.createElement(tag), props);
    for (const k of kids) if (k != null) n.append(k);
    return n;
  };
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  let rows = load();
  let sortBy = null, sortDir = 1;

  function load() {
    try { return JSON.parse(localStorage.getItem(cfg.key)) || []; } catch { return []; }
  }
  function save() {
    try { localStorage.setItem(cfg.key, JSON.stringify(rows)); }
    catch { toast("Couldn't save. This browser may be blocking storage."); }
  }

  // Sub bar: summary, search, filter, add, export
  const search = $("#search"), filter = $("#filter");
  cfg.filters.forEach((f, i) => filter.append(el("option", { value: i, textContent: f.label })));
  search.addEventListener("input", render);
  filter.addEventListener("change", render);
  $("#add").addEventListener("click", add);
  $("#export").addEventListener("click", exportCsv);

  // Table head, click a column to sort
  const head = $("#head"), body = $("#body");
  function renderHead() {
    head.replaceChildren(el("tr", {},
      ...cfg.fields.map((f) => {
        const b = el("button", { type: "button", textContent: f.label });
        if (sortBy === f.key) b.append(el("span", { className: "arrow", textContent: sortDir > 0 ? "↑" : "↓" }));
        b.addEventListener("click", () => sort(f.key));
        return el("th", { style: f.width ? `min-width:${f.width}px` : "" }, b);
      }),
      el("th", { "aria-label": "Actions" })));
  }

  function sort(key) {
    sortDir = sortBy === key ? -sortDir : 1;
    sortBy = key;
    const field = cfg.fields.find((f) => f.key === key);
    const order = field.options ? (v) => field.options.indexOf(v) : (v) => (v || "").toLowerCase();
    rows.sort((a, b) => {
      const x = a[key] || "", y = b[key] || "";
      if (!x !== !y) return x ? -1 : 1; // empty values always last
      const p = order(x), q = order(y);
      return p < q ? -sortDir : p > q ? sortDir : 0;
    });
    save();
    render();
  }

  function visible() {
    const f = cfg.filters[+filter.value || 0];
    const q = search.value.trim().toLowerCase();
    return rows.filter((r) => f.test(r) &&
      (!q || cfg.fields.some((c) => String(r[c.key] || "").toLowerCase().includes(q))));
  }

  function render() {
    renderHead();
    const list = visible();
    $("#summary").textContent = cfg.summary(rows);
    $("#table").hidden = !list.length;
    $("#empty").hidden = !!list.length;
    $("#emptyText").textContent = rows.length
      ? `No ${cfg.noun[1]} match.`
      : `No ${cfg.noun[1]} yet. Add your first one to get started.`;
    body.replaceChildren(...list.map(rowEl));
  }

  function rowEl(r) {
    const tr = el("tr");
    tr.dataset.id = r.id;
    for (const f of cfg.fields) tr.append(cellEl(r, f));
    const del = el("button", { className: "icon del", type: "button", title: `Delete ${cfg.noun[0]}`, textContent: "✕" });
    del.setAttribute("aria-label", `Delete ${cfg.noun[0]}`);
    del.addEventListener("click", () => remove(r));
    tr.append(el("td", { className: "acts" }, del));
    return tr;
  }

  function cellEl(r, f) {
    const td = el("td");
    let input;
    if (f.type === "select") {
      input = el("select", { className: "cell pill" }, ...f.options.map((o) => el("option", { value: o, textContent: o })));
      input.value = r[f.key] || f.options[0];
    } else {
      input = el("input", { className: "cell", type: f.type === "url" ? "text" : f.type || "text",
        value: r[f.key] || "", placeholder: f.placeholder || "" });
    }
    input.setAttribute("aria-label", f.label);
    const link = el("a", { className: "icon", target: "_blank", rel: "noopener", textContent: "↗", title: "Open" });
    const refresh = () => {
      const v = input.value;
      if (f.type === "select") input.dataset.v = v;
      td.classList.toggle("due", !!(f.due && f.due(v)));
      const href = v && (f.link ? f.link(v) : f.type === "url" ? toUrl(v) : null);
      link.hidden = !href;
      if (href) link.href = href;
    };
    input.addEventListener(f.type === "select" || f.type === "date" ? "change" : "input", () => {
      r[f.key] = input.value;
      save();
      refresh();
      $("#summary").textContent = cfg.summary(rows);
    });
    refresh();
    td.append(el("div", { className: "cellwrap" }, input, f.type === "url" || f.link ? link : null));
    return td;
  }

  function add() {
    const r = { id: newId(), ...cfg.blank() };
    rows.unshift(r);
    save();
    search.value = "";
    filter.value = 0;
    sortBy = null;
    render();
    body.querySelector(`tr[data-id="${r.id}"] .cell`)?.focus();
  }

  function remove(r) {
    const i = rows.indexOf(r);
    rows.splice(i, 1);
    save();
    render();
    const name = r[cfg.fields[0].key] || `this ${cfg.noun[0]}`;
    toast(`Deleted ${name}`, "Undo", () => { rows.splice(i, 0, r); save(); render(); });
  }

  function exportCsv() {
    if (!rows.length) return toast(`No ${cfg.noun[1]} to export yet.`);
    const esc = (v) => /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
    const lines = [cfg.fields.map((f) => esc(f.label)).join(",")]
      .concat(rows.map((r) => cfg.fields.map((f) => esc(String(r[f.key] || ""))).join(",")));
    const a = el("a", {
      href: URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" })),
      download: `${cfg.file}-${todayStr()}.csv`,
    });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  let toastTimer;
  function toast(msg, action, fn) {
    const s = $("#status");
    s.replaceChildren(el("span", { textContent: msg }));
    if (action) {
      const b = el("button", { type: "button", textContent: action });
      b.addEventListener("click", () => { fn(); s.classList.remove("show"); });
      s.append(b);
    }
    s.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => s.classList.remove("show"), action ? 6000 : 3000);
  }

  render();

}

function toUrl(v) {
  v = v.trim();
  return /^https?:\/\//i.test(v) ? v : "https://" + v;
}
function todayStr() {
  return new Date().toLocaleDateString("en-CA");
}
