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
import { Safe, html, renderPage, formatDate, redirect } from "./html";

try {
  await migrate();
} catch (e) {
  console.error(`Nepodařilo se připojit k databázi nebo vytvořit tabulky: ${(e as Error)?.message ?? e}`);
  process.exit(1);
}

const SITE = process.env.SITE_TITLE?.trim() || "Akce";

function page(title: string, body: Safe, status = 200) {
  return renderPage(title, html`<a href="/">${SITE}</a>`, body, status);
}

// ---------- formátování ----------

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

const CODE_RE = /^\d{6}$/;

function detailPage(ev: EventRow & { upcoming: boolean }, state: FormState & { done?: boolean; code?: string | null } = {}, status = 200) {
  const free = freeInfo(ev);
  let action: Safe;
  if (state.done) {
    action = html`<div class="notice ok" role="status"><p><strong>Díky, registrace proběhla.</strong> Těšíme se na tebe.</p>${
      state.code
        ? html`<p>Tvůj kód pro vstup:</p><p class="code">${state.code}</p><p class="small">Ulož si ho nebo si stránku vyfoť, u vstupu ho nahlásíš.</p>`
        : ""
    }</div>`;
  } else if (ev.status === "cancelled") {
    action = html`<p class="notice err">Akce je zrušená, registrace je uzavřená.</p>`;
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
  ${ev.upcoming && ev.status !== "cancelled" ? html`<p class="free${free.full ? " full" : ""}">${free.text}</p>` : ""}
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

  const { result, code } = await register(ev.slug, name, email);
  switch (result) {
    case "ok":
      // Kód jde do adresy, ať ho děkovná stránka ukáže i po obnovení (PRG).
      return redirect(`/e/${ev.slug}?ok=1&kod=${code}`);
    case "duplicate":
      return detailPage(ev, { name, email, message: "Tento e-mail už je na akci registrovaný. Kód pro vstup ti případně sdělí pořadatel." }, 200);
    case "full":
      // Mezitím se zaplnilo poslední místo – stránka ukáže „Akce je obsazená“ místo formuláře.
      return detailPage({ ...ev, registered: Math.max(ev.registered, ev.capacity ?? 0) }, {}, 409);
    case "closed":
      return detailPage({ ...ev, upcoming: false }, {}, 409);
    case "cancelled":
      return detailPage({ ...ev, status: "cancelled" }, {}, 409);
    case "not_found":
      return notFound();
  }
}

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
        const q = new URL(req.url).searchParams;
        const code = q.get("kod");
        return detailPage(ev, { done: q.has("ok"), code: code && CODE_RE.test(code) ? code : null });
      }),
      POST: safe(submit),
    },
    "/favicon.ico": new Response(null, { status: 204 }),
  },
  fetch: () => notFound(),
});

console.log(`Moje akce – veřejný web běží na ${server.url} (DB ${dbTarget})`);
