/**
 * Kontrola vstupu na akci (revizor) – samostatná služba pro vlastní subdoménu
 * (např. check.nahranekodu.cz): bun src/revizor.ts (výchozí port 3002).
 * Přihlášení jen heslem z REVIZOR_PASSWORD, session s rolí „revizor“ v tabulce sessions,
 * cookie `rsid`. Do administrace se s ní nikdo nedostane (admin vyžaduje roli „admin“).
 *
 *   /                     přihlášení, pak výběr akce
 *   /akce/:id             zadání kódu; ?kod=123456 ukáže, komu kód patří
 *   POST /akce/:id/prichod   potvrdí příchod (pole kod)
 *   POST /akce/:id/zrusit    vrátí potvrzení zpět (pole id) – pro překlep
 *
 * Serverové HTML bez JavaScriptu, stejné CSS jako veřejný web.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { LoginThrottle, clientIp } from "./throttle";
import {
  migrate,
  dbTarget,
  createSession,
  isValidSession,
  deleteSession,
  listCheckinEvents,
  getCheckinEvent,
  findRegistrationByCode,
  getRegistration,
  eventsWithCode,
  checkIn,
  undoCheckIn,
  type CheckinEvent,
  type Registration,
} from "./db";
import { Safe, html, renderPage, formatDate, redirect } from "./html";

const PASSWORD = process.env.REVIZOR_PASSWORD || "";
if (!PASSWORD) {
  console.error("Chybí REVIZOR_PASSWORD – bez něj se revizor nepřihlásí.");
  process.exit(1);
}
const SESSION_DAYS = 2;
const COOKIE = "rsid";

try {
  await migrate();
} catch (e) {
  console.error(`Nepodařilo se připojit k databázi nebo vytvořit tabulky: ${(e as Error)?.message ?? e}`);
  process.exit(1);
}

const sha = (s: string) => createHash("sha256").update(s).digest();
const safeEqual = (a: string, b: string) => timingSafeEqual(sha(a), sha(b));

const isHttps = (req: Request) =>
  req.headers.get("x-forwarded-proto") === "https" || new URL(req.url).protocol === "https:";

const isLoggedIn = (req: Bun.BunRequest<any>) => isValidSession(req.cookies.get(COOKIE), "revizor");

const throttle = new LoginThrottle("revizor");

// ---------- HTML ----------

function page(title: string, body: Safe, opts: { status?: number; loggedIn?: boolean } = {}) {
  const header = html`<a href="/">Kontrola vstupu</a>${
    opts.loggedIn
      ? html`<form method="post" action="/logout" class="inline"><button type="submit" class="link">Odhlásit</button></form>`
      : ""
  }`;
  // Stránky revizora nemají zůstat v cache sdíleného zařízení.
  return renderPage(`${title} – Kontrola vstupu`, header, body, opts.status ?? 200, { "Cache-Control": "no-store" });
}

const counts = (ev: CheckinEvent) =>
  html`<span class="free">Dorazilo ${ev.checked_in} z ${ev.registered}</span>${
    ev.cancelled ? html` <span class="badge cancelled-event">Zrušená akce</span>` : ""
  }`;

const eventMeta = (ev: CheckinEvent) =>
  html`<p class="meta"><time datetime="${ev.starts_at}">${formatDate(ev.starts_at)}</time>${
    ev.place ? html`<span>${ev.place}</span>` : ""
  }</p>`;

/** `2026-12-01 18:05:12` → „1. 12. v 18:05“. */
function stamp(s: string) {
  const [date, time] = s.split(" ");
  const [, m, d] = date.split("-").map(Number);
  return `${d}. ${m}. v ${time.slice(0, 5)}`;
}

/** Hláška na přihlašovací stránce podle parametrů z přesměrování po POST /login. */
function loginError(q: URLSearchParams): string | null {
  const min = Number(q.get("zamceno"));
  if (q.has("zamceno")) return `Příliš mnoho chybných pokusů. Zkus to znovu za ${min > 0 ? min : 1} min.`;
  return q.has("chyba") ? "Špatné heslo." : null;
}

function loginPage(error: string | null = null) {
  return page(
    "Přihlášení",
    html`<form method="post" action="/login" class="register">
  <h1>Kontrola vstupu</h1>
  ${error ? html`<p class="notice err" role="alert">${error}</p>` : ""}
  <label>Heslo <input name="password" type="password" autocomplete="current-password" required autofocus></label>
  <button type="submit">Přihlásit</button>
</form>`,
    { status: error ? 401 : 200 },
  );
}

async function eventsPage() {
  const events = await listCheckinEvents();
  const items = events.map(
    (ev) => html`<li><a class="card" href="/akce/${ev.id}">
  <h2>${ev.title}</h2>
  ${eventMeta(ev)}
  ${counts(ev)}
</a></li>`,
  );
  return page(
    "Akce",
    html`<h1>Vyber akci</h1>
${items.length ? html`<ul class="events">${items}</ul>` : html`<p class="empty">Žádná nadcházející akce s registracemi.</p>`}`,
    { loggedIn: true },
  );
}

type CheckState =
  | { kind: "form"; message?: Safe }
  | { kind: "found"; registration: Registration };

function eventPage(ev: CheckinEvent, state: CheckState, status = 200) {
  let content: Safe;

  if (state.kind === "found") {
    const r = state.registration;
    content = html`<div class="result${r.checked_in_at ? " warn" : ""}">
  <p class="code">${r.code}</p>
  <p class="who">${r.name}</p>
  <p class="meta"><span>${r.email}</span></p>
  ${
    r.checked_in_at
      ? html`<p class="notice err" role="alert"><strong>Už dorazil/a</strong> – příchod potvrzen ${stamp(r.checked_in_at)}.</p>
  <a class="button secondary" href="/akce/${ev.id}">Další kód</a>`
      : html`<form method="post" action="/akce/${ev.id}/prichod">
    <input type="hidden" name="kod" value="${r.code}">
    <button type="submit" class="big">Potvrdit příchod</button>
  </form>
  <a class="button secondary" href="/akce/${ev.id}">Zpět</a>`
  }
</div>`;
  } else {
    content = html`${state.message ?? ""}
<form method="get" action="/akce/${ev.id}" class="register code-form">
  <label>Kód účastníka
    <input name="kod" class="code-input" inputmode="numeric" pattern="[0-9 ]*" maxlength="7" autocomplete="off" required autofocus>
  </label>
  <button type="submit">Ověřit</button>
</form>`;
  }

  return page(
    ev.title,
    html`<p class="back"><a href="/">← Jiná akce</a></p>
<h1>${ev.title}</h1>
${eventMeta(ev)}
${counts(ev)}
${content}`,
    { status, loggedIn: true },
  );
}

// ---------- handlery ----------

/** Obal: chyba (např. výpadek DB) → stránka 500 bez stack trace. */
function safe(fn: (req: Bun.BunRequest<any>) => Promise<Response>) {
  return async (req: Bun.BunRequest<any>) => {
    try {
      return await fn(req);
    } catch (e) {
      console.error(e);
      return page("Chyba", html`<h1>Něco se pokazilo</h1><p>Zkus to prosím za chvíli znovu.</p>`, { status: 500 });
    }
  };
}

/** Obal pro přihlášeného revizora. */
function auth(fn: (req: Bun.BunRequest<any>) => Promise<Response>) {
  return safe(async (req) => ((await isLoggedIn(req)) ? fn(req) : redirect("/")));
}

const notFound = () =>
  page("Nenalezeno", html`<h1>Akce nenalezena</h1><p><a href="/">← Zpět na výběr akce</a></p>`, { status: 404, loggedIn: true });

function parseId(raw: string): number | null {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 && id <= 4294967295 ? id : null;
}

/** „123 456“ → „123456“; null, když to není 6 číslic. */
function parseCode(raw: unknown): string | null {
  const s = String(raw ?? "").replace(/\s+/g, "");
  return /^\d{6}$/.test(s) ? s : null;
}

async function loadEvent(req: Bun.BunRequest<any>) {
  const id = parseId(req.params.id);
  return id ? await getCheckinEvent(id) : null;
}

async function showEvent(req: Bun.BunRequest<any>) {
  const ev = await loadEvent(req);
  if (!ev) return notFound();
  const q = new URL(req.url).searchParams;

  // Po potvrzení: krátké shrnutí s možností vrátit omyl.
  const okId = parseId(q.get("ok") ?? "");
  if (okId) {
    const r = await getRegistration(ev.id, okId);
    if (r?.checked_in_at) {
      return eventPage(ev, {
        kind: "form",
        message: html`<div class="notice ok" role="status"><strong>✓ ${r.name}</strong> – příchod potvrzen.
  <form method="post" action="/akce/${ev.id}/zrusit" class="inline">
    <input type="hidden" name="id" value="${r.id}"><button type="submit" class="link">Vrátit</button>
  </form></div>`,
      });
    }
  }

  if (!q.has("kod")) return eventPage(ev, { kind: "form" });

  const code = parseCode(q.get("kod"));
  if (!code) {
    return eventPage(ev, { kind: "form", message: html`<p class="notice err" role="alert">Kód má 6 číslic.</p>` }, 400);
  }
  const registration = await findRegistrationByCode(ev.id, code);
  if (registration) return eventPage(ev, { kind: "found", registration });

  const other = await eventsWithCode(code, ev.id);
  const message = other.length
    ? html`<p class="notice err" role="alert"><strong>Kód ${code} na tuto akci neplatí.</strong> Patří k jiné akci: ${other.map(
        (o, i) => html`${i ? ", " : ""}${o.title} (${formatDate(o.starts_at)})`,
      )}.</p>`
    : html`<p class="notice err" role="alert"><strong>Kód ${code} neexistuje.</strong> Zkontroluj ho a zkus to znovu.</p>`;
  return eventPage(ev, { kind: "form", message }, 404);
}

// ---------- server ----------

const server = Bun.serve({
  port: Number(process.env.PORT ?? 3002),
  development: process.env.NODE_ENV !== "production",
  routes: {
    "/": {
      GET: safe(async (req) => ((await isLoggedIn(req)) ? eventsPage() : loginPage(loginError(new URL(req.url).searchParams)))),
    },

    "/login": {
      POST: safe(async (req) => {
        const form = await req.formData().catch(() => null);
        const pass = String(form?.get("password") ?? "");
        const res = throttle.attempt(clientIp(req, server), () => safeEqual(pass, PASSWORD));
        if (!res.ok) {
          if (res.locked) return redirect(`/?zamceno=${res.minutes}`);
          await Bun.sleep(1000); // zpomalí hádání hesla
          return redirect("/?chyba=1");
        }
        const token = await createSession(SESSION_DAYS, "revizor");
        req.cookies.set(COOKIE, token, {
          path: "/",
          httpOnly: true,
          sameSite: "lax",
          secure: isHttps(req),
          maxAge: SESSION_DAYS * 24 * 60 * 60,
        });
        return redirect("/");
      }),
    },

    "/logout": {
      POST: safe(async (req) => {
        const token = req.cookies.get(COOKIE);
        if (token) await deleteSession(token);
        req.cookies.delete({ name: COOKIE, path: "/" });
        return redirect("/");
      }),
    },

    "/akce/:id": { GET: auth(showEvent) },

    "/akce/:id/prichod": {
      POST: auth(async (req) => {
        const ev = await loadEvent(req);
        if (!ev) return notFound();
        const form = await req.formData().catch(() => null);
        const code = parseCode(form?.get("kod"));
        if (!code) return redirect(`/akce/${ev.id}`);
        const res = await checkIn(ev.id, code);
        if (res.result === "ok") return redirect(`/akce/${ev.id}?ok=${res.registration.id}`);
        // Už potvrzený nebo neplatný kód – stránka s kódem ukáže proč.
        return redirect(`/akce/${ev.id}?kod=${code}`);
      }),
    },

    "/akce/:id/zrusit": {
      POST: auth(async (req) => {
        const ev = await loadEvent(req);
        if (!ev) return notFound();
        const form = await req.formData().catch(() => null);
        const id = parseId(String(form?.get("id") ?? ""));
        if (id) await undoCheckIn(ev.id, id);
        return redirect(`/akce/${ev.id}`);
      }),
    },

    "/favicon.ico": new Response(null, { status: 204 }),
  },
  // Neznámá cesta → zpět na začátek (přihlášení nebo výběr akce).
  fetch: () => redirect("/"),
});

console.log(`Moje akce – kontrola vstupu běží na ${server.url} (DB ${dbTarget})`);
