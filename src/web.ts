/**
 * Veřejný web „Moje akce“ – bez přihlášení:
 *   /         nadcházející veřejné akce s počtem volných míst
 *   /e/:slug  detail akce a registrační formulář (jméno, e-mail)
 * Spouští se jako samostatná služba: bun src/web.ts (výchozí port 3000).
 *
 * Stránky se skládají na serveru jako čisté HTML s CSS vloženým do stránky – žádný
 * JavaScript, jeden request na stránku. Formulář funguje klasickým POST → přesměrování.
 */
import { migrate, listPublicEvents, getPublicEvent, register, dbTarget, MAX_LEN, type EventRow } from "./db";

try {
  await migrate();
} catch (e) {
  console.error(`Nepodařilo se připojit k databázi nebo vytvořit tabulky: ${(e as Error)?.message ?? e}`);
  process.exit(1);
}

const CSS = await Bun.file(new URL("../public/web.css", import.meta.url)).text();
const SITE = process.env.SITE_TITLE?.trim() || "Akce";

// ---------- HTML ----------

/** Už escapované HTML. Hodnoty vložené do `html` se escapují, pokud to nejsou Safe/pole Safe. */
class Safe {
  constructor(readonly value: string) {}
}
const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]);

function part(v: unknown): string {
  if (v instanceof Safe) return v.value;
  if (Array.isArray(v)) return v.map(part).join("");
  if (v === null || v === undefined || v === false) return "";
  return esc(String(v));
}

function html(strings: TemplateStringsArray, ...values: unknown[]): Safe {
  let out = strings[0];
  values.forEach((v, i) => (out += part(v) + strings[i + 1]));
  return new Safe(out);
}

const HEADERS = {
  "Content-Type": "text/html;charset=utf-8",
  "Cache-Control": "no-cache",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  // Stránka nepotřebuje žádný skript ani cizí zdroj.
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

function page(title: string, body: Safe, status = 200) {
  const doc = html`<!doctype html>
<html lang="cs">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<style>${new Safe(CSS)}</style>
</head>
<body>
<header class="site"><a href="/">${SITE}</a></header>
<main>
${body}
</main>
</body>
</html>`;
  return new Response(doc.value, { status, headers: HEADERS });
}

// ---------- formátování ----------

/** `2026-12-01T18:00` → „út 1. 12. 2026 v 18:00“ (místní čas akce, bez převodu zón). */
function formatDate(s: string) {
  const [date, time] = s.split("T");
  const [y, m, d] = date.split("-").map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("cs-CZ", { weekday: "short", timeZone: "UTC" });
  return `${wd} ${d}. ${m}. ${y}${time ? ` v ${time.slice(0, 5)}` : ""}`;
}

/** 1 místo, 2–4 místa, 5+ míst. */
const places = (n: number) => `${n} ${n === 1 ? "místo" : n >= 2 && n <= 4 ? "místa" : "míst"}`;

function freeInfo(ev: EventRow): { text: string; full: boolean } {
  if (ev.capacity === null) return { text: "Volná místa", full: false };
  const free = Math.max(0, ev.capacity - ev.registered);
  return free === 0 ? { text: "Obsazeno", full: true } : { text: `Volno: ${places(free)} z ${ev.capacity}`, full: false };
}

function eventMeta(ev: EventRow) {
  return html`<p class="meta"><time datetime="${ev.starts_at}">${formatDate(ev.starts_at)}</time>${
    ev.place ? html`<span>${ev.place}</span>` : ""
  }</p>`;
}

// ---------- stránky ----------

async function listPage() {
  const events = await listPublicEvents();
  const items = events.map((ev) => {
    const free = freeInfo(ev);
    return html`<li><a class="card" href="/e/${ev.slug}">
  <h2>${ev.title}</h2>
  ${eventMeta(ev)}
  <span class="free${free.full ? " full" : ""}">${free.text}</span>
</a></li>`;
  });
  return page(
    SITE,
    html`<h1>Nadcházející akce</h1>
${items.length ? html`<ul class="events">${items}</ul>` : html`<p class="empty">Teď nejsou vypsané žádné akce. Zkus to později.</p>`}`,
  );
}

type FormState = { name?: string; email?: string; message?: string; error?: boolean };

function detailPage(ev: EventRow & { upcoming: boolean }, state: FormState & { done?: boolean } = {}, status = 200) {
  const free = freeInfo(ev);
  let action: Safe;
  if (state.done) {
    action = html`<p class="notice ok" role="status"><strong>Díky, registrace proběhla.</strong> Těšíme se na tebe.</p>`;
  } else if (!ev.upcoming) {
    action = html`<p class="notice">Akce už proběhla, registrace je uzavřená.</p>`;
  } else if (free.full && !state.message) {
    action = html`<p class="notice err">Akce je obsazená.</p>`;
  } else {
    action = html`<form method="post" class="register" novalidate>
  <h2>Registrace</h2>
  ${state.message ? html`<p class="notice${state.error ? " err" : ""}" role="alert">${state.message}</p>` : ""}
  <label>Jméno <input name="name" required maxlength="${MAX_LEN.name}" autocomplete="name" value="${state.name ?? ""}"></label>
  <label>E-mail <input name="email" type="email" required maxlength="${MAX_LEN.email}" autocomplete="email" inputmode="email" value="${state.email ?? ""}"></label>
  <label class="hp" aria-hidden="true">Nevyplňuj <input name="website" tabindex="-1" autocomplete="off"></label>
  <button type="submit">Registrovat se</button>
</form>`;
  }
  return page(
    `${ev.title} – ${SITE}`,
    html`<p class="back"><a href="/">← Všechny akce</a></p>
<article>
  <h1>${ev.title}</h1>
  ${eventMeta(ev)}
  ${ev.upcoming ? html`<p class="free${free.full ? " full" : ""}">${free.text}</p>` : ""}
  ${action}
</article>`,
    status,
  );
}

const notFound = () =>
  page(`Nenalezeno – ${SITE}`, html`<h1>Stránka nenalezena</h1><p>Akce neexistuje nebo už není zveřejněná.</p><p><a href="/">← Všechny akce</a></p>`, 404);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function submit(req: Bun.BunRequest<"/e/:slug">) {
  const slug = req.params.slug;
  const form = await req.formData().catch(() => null);
  const name = String(form?.get("name") ?? "").trim().replace(/\s+/g, " ");
  const email = String(form?.get("email") ?? "").trim().toLowerCase();

  const ev = await getPublicEvent(slug);
  if (!ev) return notFound();

  // Skryté pole vyplní jen roboti – tváříme se, že vše prošlo, ale nic neukládáme.
  if (String(form?.get("website") ?? "") !== "") return redirect(`/e/${ev.slug}?ok=1`);

  const invalid =
    !name ? "Vyplň jméno." :
    name.length > MAX_LEN.name ? `Jméno může mít nejvýš ${MAX_LEN.name} znaků.` :
    !email ? "Vyplň e-mail." :
    email.length > MAX_LEN.email || !EMAIL_RE.test(email) ? "Tohle nevypadá jako platný e-mail." :
    null;
  if (invalid) return detailPage(ev, { name, email, message: invalid, error: true }, 400);

  const result = await register(ev.slug, name, email);
  switch (result) {
    case "ok":
      return redirect(`/e/${ev.slug}?ok=1`);
    case "duplicate":
      return detailPage(ev, { name, email, message: "Tento e-mail už je na akci registrovaný, není potřeba nic dalšího." }, 200);
    case "full":
      // Mezitím se zaplnilo poslední místo – stránka ukáže „Akce je obsazená“ místo formuláře.
      return detailPage({ ...ev, registered: Math.max(ev.registered, ev.capacity ?? 0) }, {}, 409);
    case "closed":
      return detailPage({ ...ev, upcoming: false }, {}, 409);
    case "not_found":
      return notFound();
  }
}

const redirect = (to: string) => new Response(null, { status: 303, headers: { Location: to } });

/** Chyba (např. výpadek DB) → stránka 500 bez stack trace. */
function safe<T extends string>(fn: (req: Bun.BunRequest<T>) => Promise<Response>) {
  return async (req: Bun.BunRequest<T>) => {
    try {
      return await fn(req);
    } catch (e) {
      console.error(e);
      return page(`Chyba – ${SITE}`, html`<h1>Něco se pokazilo</h1><p>Zkus to prosím za chvíli znovu.</p>`, 500);
    }
  };
}

// ---------- server ----------

const server = Bun.serve({
  port: Number(process.env.PORT ?? 3000),
  development: process.env.NODE_ENV !== "production",
  routes: {
    "/": { GET: safe(listPage) },
    "/e/:slug": {
      GET: safe(async (req) => {
        const ev = await getPublicEvent(req.params.slug);
        if (!ev) return notFound();
        return detailPage(ev, { done: new URL(req.url).searchParams.has("ok") });
      }),
      POST: safe(submit),
    },
    "/favicon.ico": new Response(null, { status: 204 }),
  },
  fetch: () => notFound(),
});

console.log(`Moje akce – veřejný web běží na ${server.url} (DB ${dbTarget})`);
