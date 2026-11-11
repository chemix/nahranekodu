const STATUS_LABELS = { planned: "Plánovaná", confirmed: "Potvrzená", done: "Proběhlá" };
const COLS = ["Datum", "Název", "Místo", "Kap.", "Stav", "Poznámka", ""];

const $ = (sel) => document.querySelector(sel);
const filterEl = $("#filter");
const msgEl = $("#msg");

let events = [];
let editingId = null;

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
  for (const f of fields) if (f.name) o[f.name] = f.value;
  if (o.capacity === "") o.capacity = null;
  return o;
}

// ---------- vykreslení ----------

function viewRow(ev) {
  return el(
    "tr",
    { class: `st-${ev.status}` },
    td(COLS[0], el("span", { class: "date" }, formatDate(ev.starts_at))),
    td(COLS[1], el("strong", {}, ev.title)),
    td(COLS[2], ev.place ?? ""),
    td(COLS[3], ev.capacity ?? ""),
    td(COLS[4], el("span", { class: `badge ${ev.status}` }, STATUS_LABELS[ev.status])),
    td(COLS[5], el("span", { class: "note" }, ev.note ?? "")),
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
    capacity: el("input", { name: "capacity", type: "number", min: 0, step: 1, value: ev.capacity ?? "" }),
    status: statusSelect(ev.status),
    note: el("textarea", { name: "note", rows: 1 }),
  };
  inputs.note.value = ev.note ?? "";

  const save = async () => {
    const fields = Object.values(inputs);
    const invalid = fields.find((f) => !f.checkValidity());
    if (invalid) return invalid.reportValidity();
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
    td(COLS[3], inputs.capacity),
    td(COLS[4], inputs.status),
    td(COLS[5], inputs.note),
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

// ---------- akce ----------

function startEdit(id) {
  editingId = id;
  render();
}

async function remove(ev) {
  if (!confirm(`Opravdu smazat akci „${ev.title}“?`)) return;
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

// ---------- záložky (Nadcházející / Archiv), stav v URL hashi ----------

function showTab() {
  const tab = location.hash === "#archiv" ? "past" : "upcoming";
  for (const t of ["upcoming", "past"]) {
    $(`#tab-${t}`).hidden = t !== tab;
    $(`.tabs [data-tab=${t}]`).classList.toggle("active", t === tab);
  }
  if (editingId) { editingId = null; render(); }
}
window.addEventListener("hashchange", showTab);
showTab();

load();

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
