const STATUS_LABELS = { planned: "Plánovaná", confirmed: "Potvrzená", done: "Proběhlá", cancelled: "Zrušená" };
const COLS = ["Datum", "Název", "Místo", "Obsazenost", "Veřejná", "Stav", "Poznámka", ""];

const $ = (sel) => document.querySelector(sel);
const filterEl = $("#filter");
const msgEl = $("#msg");

let events = [];
let editingId = null;
/** Základní adresa veřejného webu z PUBLIC_URL (null = nenastavená). */
let publicUrl = null;
/** Kam vede „Zpět“ z detailu – záložka, ze které se přišlo. */
let listHash = "#";

// ---------- API ----------

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...options.headers },
  });
  // Session vypršela nebo byla odhlášena jinde → zpět na přihlášení.
  if (res.status === 401) {
    location.href = "/login";
    throw new Error("Nejsi přihlášený.");
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Chyba ${res.status}`);
  return data;
}

async function load() {
  try {
    const status = filterEl.value;
    events = await api(`/api/events${status ? `?status=${status}` : ""}`);
    render();
  } catch (e) {
    flash(e.message, true);
  }
}

// ---------- pomocné ----------

function flash(text, isError = false) {
  msgEl.textContent = text;
  msgEl.classList.toggle("error", isError);
  msgEl.hidden = false;
  clearTimeout(flash.t);
  flash.t = setTimeout(() => (msgEl.hidden = true), 3000);
}

const pad = (n) => String(n).padStart(2, "0");
function nowKey() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
// Akce jen s datem (bez času) bereme jako nadcházející až do konce dne.
const sortKey = (s) => (s.length === 10 ? `${s}T23:59` : s.slice(0, 16));

function formatDate(s) {
  const [date, time] = s.split("T");
  const [y, m, d] = date.split("-").map(Number);
  const wd = new Date(y, m - 1, d).toLocaleDateString("cs-CZ", { weekday: "short" });
  return `${wd} ${d}. ${m}. ${y}${time ? ` ${time.slice(0, 5)}` : ""}`;
}

/** `2026-11-10 14:05:33` → „10. 11. 2026 14:05“. */
function formatStamp(s) {
  const [date, time] = s.split(" ");
  const [y, m, d] = date.split("-").map(Number);
  return `${d}. ${m}. ${y} ${time.slice(0, 5)}`;
}

const publicLink = (ev) => (publicUrl ? `${publicUrl}/e/${encodeURIComponent(ev.slug)}` : null);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined && v !== false) node.setAttribute(k, v);
  }
  for (const c of children) node.append(c ?? "");
  return node;
}

function td(label, ...children) {
  return el("td", { "data-label": label }, ...children);
}

function statusSelect(value) {
  const sel = el("select", { name: "status" });
  for (const [v, label] of Object.entries(STATUS_LABELS)) {
    sel.append(el("option", { value: v, selected: v === value }, label));
  }
  return sel;
}

function formToObject(fields) {
  const o = {};
  for (const f of fields) if (f.name) o[f.name] = f.type === "checkbox" ? f.checked : f.value;
  if (o.capacity === "") o.capacity = null;
  return o;
}

/** „12 / 30“, bez kapacity „12 / ∞“. */
function occupancy(ev) {
  const full = ev.capacity !== null && ev.registered >= ev.capacity;
  return el(
    "span",
    { class: `occupancy${full ? " full" : ""}`, title: full ? "Obsazeno" : null },
    `${ev.registered} / ${ev.capacity ?? "∞"}`,
  );
}

/** Přepínač is_public – ukládá se hned po kliknutí. */
function publicToggle(ev) {
  const box = el("input", {
    type: "checkbox",
    checked: ev.is_public,
    "aria-label": `Zveřejnit akci „${ev.title}“`,
    title: ev.is_public ? "Veřejná – zobrazuje se na webu" : "Neveřejná",
  });
  box.addEventListener("change", async () => {
    box.disabled = true;
    try {
      const updated = await api(`/api/events/${ev.id}`, { method: "PATCH", body: JSON.stringify({ is_public: box.checked }) });
      flash(updated.is_public ? "Akce je veřejná." : "Akce už není veřejná.");
      load();
      if (detailId() === ev.id) loadDetail(ev.id);
    } catch (e) {
      box.checked = !box.checked;
      flash(e.message, true);
    } finally {
      box.disabled = false;
    }
  });
  return el("label", { class: "toggle" }, box);
}

// ---------- vykreslení přehledu ----------

function viewRow(ev) {
  return el(
    "tr",
    { class: `st-${ev.status}` },
    td(COLS[0], el("span", { class: "date" }, formatDate(ev.starts_at))),
    td(COLS[1], el("a", { href: `#akce/${ev.id}`, class: "title" }, ev.title)),
    td(COLS[2], ev.place ?? ""),
    td(COLS[3], occupancy(ev)),
    td(COLS[4], publicToggle(ev)),
    td(COLS[5], el("span", { class: `badge ${ev.status}` }, STATUS_LABELS[ev.status])),
    td(COLS[6], el("span", { class: "note" }, ev.note ?? "")),
    td(
      "",
      el("div", { class: "row-actions" },
        el("button", { type: "button", onclick: () => startEdit(ev.id) }, "Upravit"),
        el("button", { type: "button", class: "danger", onclick: () => remove(ev) }, "Smazat"),
      ),
    ),
  );
}

function editRow(ev) {
  const inputs = {
    starts_at: el("input", { name: "starts_at", type: "datetime-local", required: true, value: ev.starts_at.length === 10 ? `${ev.starts_at}T00:00` : ev.starts_at.slice(0, 16) }),
    title: el("input", { name: "title", required: true, value: ev.title }),
    place: el("input", { name: "place", value: ev.place ?? "" }),
    capacity: el("input", { name: "capacity", type: "number", min: 0, step: 1, value: ev.capacity ?? "", placeholder: "kapacita", "aria-label": "Kapacita" }),
    is_public: el("input", { name: "is_public", type: "checkbox", checked: ev.is_public, "aria-label": "Veřejná" }),
    status: statusSelect(ev.status),
    note: el("textarea", { name: "note", rows: 1 }),
  };
  inputs.note.value = ev.note ?? "";

  const save = async () => {
    const fields = Object.values(inputs);
    const invalid = fields.find((f) => !f.checkValidity());
    if (invalid) return invalid.reportValidity();
    // Zrušení akce rozešle e-maily všem registrovaným – to už nejde vzít zpět.
    if (inputs.status.value === "cancelled" && ev.status !== "cancelled" && ev.registered > 0 &&
        !confirm(`Zrušit akci „${ev.title}“? Registrovaným (${ev.registered}) odejde e-mail, že se akce nekoná.`)) return;
    try {
      await api(`/api/events/${ev.id}`, { method: "PATCH", body: JSON.stringify(formToObject(fields)) });
      editingId = null;
      flash("Uloženo.");
      load();
    } catch (e) {
      flash(e.message, true);
    }
  };
  const cancel = () => { editingId = null; render(); };

  const row = el(
    "tr",
    { class: "editing" },
    td(COLS[0], inputs.starts_at),
    td(COLS[1], inputs.title),
    td(COLS[2], inputs.place),
    td(COLS[3], el("div", { class: "cap-edit" }, el("span", {}, `${ev.registered} /`), inputs.capacity)),
    td(COLS[4], el("label", { class: "toggle" }, inputs.is_public)),
    td(COLS[5], inputs.status),
    td(COLS[6], inputs.note),
    td("",
      el("div", { class: "row-actions" },
        el("button", { type: "button", class: "primary", onclick: save }, "Uložit"),
        el("button", { type: "button", onclick: cancel }, "Zrušit"),
      ),
    ),
  );
  row.addEventListener("keydown", (e) => {
    if (e.key === "Escape") cancel();
    if (e.key === "Enter" && e.target.tagName !== "TEXTAREA") { e.preventDefault(); save(); }
  });
  return row;
}

function fill(tbody, countEl, list, emptyText) {
  tbody.replaceChildren(
    ...(list.length
      ? list.map((ev) => (ev.id === editingId ? editRow(ev) : viewRow(ev)))
      : [el("tr", { class: "empty" }, el("td", { colspan: COLS.length }, emptyText))]),
  );
  countEl.textContent = list.length ? `(${list.length})` : "";
}

function render() {
  const now = nowKey();
  const upcoming = events.filter((e) => sortKey(e.starts_at) >= now)
    .sort((a, b) => sortKey(a.starts_at).localeCompare(sortKey(b.starts_at)));
  const past = events.filter((e) => sortKey(e.starts_at) < now)
    .sort((a, b) => sortKey(b.starts_at).localeCompare(sortKey(a.starts_at)));

  fill($("#upcoming"), $("#upcoming-count"), upcoming, "Žádné nadcházející akce.");
  fill($("#past"), $("#past-count"), past, "Žádné minulé akce.");

  if (editingId) document.querySelector("tr.editing input[name=title]")?.focus();
}

// ---------- detail akce se seznamem registrací ----------

const detailId = () => {
  const m = /^#akce\/(\d+)$/.exec(location.hash);
  return m ? Number(m[1]) : null;
};

async function loadDetail(id) {
  const box = $("#detail");
  try {
    const [ev, regs] = await Promise.all([api(`/api/events/${id}`), api(`/api/events/${id}/registrations`)]);
    if (detailId() !== id) return; // mezitím se přešlo jinam
    box.replaceChildren(...detailView(ev, regs));
  } catch (e) {
    box.replaceChildren(el("p", { class: "msg error" }, e.message));
  }
}

function detailView(ev, regs) {
  const link = publicLink(ev);
  const facts = el("dl", { class: "facts" },
    el("dt", {}, "Začátek"), el("dd", {}, formatDate(ev.starts_at)),
    el("dt", {}, "Místo"), el("dd", {}, ev.place ?? "–"),
    el("dt", {}, "Stav"), el("dd", {}, el("span", { class: `badge ${ev.status}` }, STATUS_LABELS[ev.status])),
    el("dt", {}, "Obsazenost"), el("dd", {}, occupancy(ev)),
    el("dt", {}, "Veřejná"), el("dd", {}, publicToggle(ev)),
    el("dt", {}, "Veřejná stránka"),
    el("dd", {},
      link ? el("a", { href: link, target: "_blank", rel: "noopener" }, link) : el("span", { class: "muted" }, "Nastav PUBLIC_URL, ať tu je odkaz."),
      link && !ev.is_public ? el("span", { class: "muted" }, " (akce není veřejná, stránka zatím nefunguje)") : "",
    ),
  );
  if (ev.note) facts.append(el("dt", {}, "Poznámka"), el("dd", { class: "note" }, ev.note));

  const RCOLS = ["Jméno", "E-mail", "Kód", "Registrace", "Dorazil", ""];
  const rows = regs.length
    ? regs.map((r) =>
        el("tr", {},
          td(RCOLS[0], el("strong", {}, r.name)),
          td(RCOLS[1], el("a", { href: `mailto:${r.email}` }, r.email)),
          td(RCOLS[2], el("span", { class: "code" }, r.code)),
          td(RCOLS[3], el("span", { class: "date" }, formatStamp(r.created_at))),
          td(RCOLS[4], r.checked_in_at
            ? el("span", { class: "date arrived" }, `✓ ${formatStamp(r.checked_in_at)}`)
            : el("span", { class: "muted" }, "–")),
          td("", el("div", { class: "row-actions" },
            el("button", { type: "button", class: "danger", onclick: () => removeRegistration(ev, r) }, "Smazat"))),
        ))
    : [el("tr", { class: "empty" }, el("td", { colspan: RCOLS.length }, "Zatím žádné registrace."))];

  return [
    el("h2", { class: "detail-title" }, ev.title),
    facts,
    el("div", { class: "detail-head" },
      el("h3", {}, "Registrace ", el("span", { class: "count" },
        `(${regs.length}${regs.length ? `, dorazilo ${regs.filter((r) => r.checked_in_at).length}` : ""})`)),
      regs.length ? el("a", { class: "button", href: `/api/events/${ev.id}/registrations.csv`, download: "" }, "Export CSV") : "",
    ),
    el("table", {},
      el("thead", {}, el("tr", {}, ...RCOLS.map((c) => el("th", {}, c)))),
      el("tbody", {}, ...rows),
    ),
  ];
}

async function removeRegistration(ev, r) {
  if (!confirm(`Smazat registraci ${r.name} (${r.email}) z akce „${ev.title}“?`)) return;
  try {
    await api(`/api/registrations/${r.id}`, { method: "DELETE" });
    flash("Registrace smazána.");
    loadDetail(ev.id);
    load();
  } catch (e) {
    flash(e.message, true);
  }
}

// ---------- akce ----------

function startEdit(id) {
  editingId = id;
  render();
}

async function remove(ev) {
  const regs = ev.registered ? ` Smažou se i její registrace (${ev.registered}).` : "";
  if (!confirm(`Opravdu smazat akci „${ev.title}“?${regs}`)) return;
  try {
    await api(`/api/events/${ev.id}`, { method: "DELETE" });
    if (editingId === ev.id) editingId = null;
    flash("Smazáno.");
    load();
  } catch (e) {
    flash(e.message, true);
  }
}

// ---------- modální okno pro přidání akce ----------

const addDialog = $("#add-dialog");
const addForm = $("#add-form");
const addError = $("#add-error");

function openAdd() {
  if (editingId) { editingId = null; render(); }
  addForm.reset();
  addError.hidden = true;
  addDialog.showModal();
  addForm.elements.title.focus();
}

$("#add-open").addEventListener("click", openAdd);
for (const b of addDialog.querySelectorAll("[data-close]")) b.addEventListener("click", () => addDialog.close());
// Klik na podklad (mimo obsah okna) okno zavře. Esc zavírá <dialog> sám.
addDialog.addEventListener("click", (e) => { if (e.target === addDialog) addDialog.close(); });

addForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const submitBtn = addForm.querySelector("[type=submit]");
  submitBtn.disabled = true;
  addError.hidden = true;
  try {
    await api("/api/events", { method: "POST", body: JSON.stringify(formToObject(addForm.elements)) });
    addDialog.close();
    flash("Akce přidána.");
    load();
  } catch (err) {
    // Chybu ukážeme přímo v okně, aby nezmizela za podkladem.
    addError.textContent = err.message;
    addError.hidden = false;
  } finally {
    submitBtn.disabled = false;
  }
});

filterEl.addEventListener("change", () => { editingId = null; load(); });

// ---------- záložky (Nadcházející / Archiv / detail akce), stav v URL hashi ----------

function showTab() {
  const id = detailId();
  const tab = id ? "detail" : location.hash === "#archiv" ? "past" : "upcoming";
  if (!id) listHash = location.hash || "#";
  for (const t of ["upcoming", "past", "detail"]) {
    $(`#tab-${t}`).hidden = t !== tab;
    $(`.tabs [data-tab=${t}]`)?.classList.toggle("active", t === tab);
  }
  $("#detail-back").href = listHash;
  if (id) {
    $("#detail").replaceChildren(el("p", { class: "muted" }, "Načítám…"));
    loadDetail(id);
  }
  if (editingId) { editingId = null; render(); }
}
window.addEventListener("hashchange", showTab);

load();
// Detail potřebuje PUBLIC_URL pro odkaz, proto se první záložka ukáže až po načtení konfigurace.
api("/api/config")
  .then((c) => (publicUrl = c.public_url ?? null))
  .catch(() => {})
  .finally(showTab);

// ---------- přepínač světlého / tmavého tématu ----------

const themeBtn = $("#theme-toggle");
const systemDark = matchMedia("(prefers-color-scheme: dark)");
const currentTheme = () => document.documentElement.dataset.theme || (systemDark.matches ? "dark" : "light");

function updateThemeBtn() {
  const dark = currentTheme() === "dark";
  const label = dark ? "Přepnout na světlé téma" : "Přepnout na tmavé téma";
  themeBtn.replaceChildren(dark ? "☀︎" : "☾", el("span", { class: "theme-label" }, dark ? " Světlý" : " Tmavý"));
  themeBtn.title = label;
  themeBtn.setAttribute("aria-label", label);
}
themeBtn.addEventListener("click", () => {
  const next = currentTheme() === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("theme", next); } catch {}
  updateThemeBtn();
});
systemDark.addEventListener("change", updateThemeBtn);
updateThemeBtn();
