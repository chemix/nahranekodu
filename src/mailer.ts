/**
 * Fronta e-mailů – čtvrtá samostatná služba (compose služba `mail`, výchozí port 3003,
 * vlastní subdoména, např. fronta.nahranekodu.cz): bun src/mailer.ts
 *
 * V jednom procesu běží:
 *   worker     bere z tabulky `emails` čekající e-maily a odesílá je (SMTP, nebo nasucho)
 *   plánovač   jednou za minutu: připomínky na zítřejší akce, návrat přerušených, úklid
 *   UI         přehled fronty za heslem FRONTA_PASSWORD (session s rolí „fronta“, cookie `fsid`)
 *
 *   /                      přihlášení, pak přehled (?stav=queued|sending|sent|failed|cancelled)
 *   /email/:id             detail s náhledem
 *   /email/:id/nahled      samotné HTML e-mailu pro <iframe> (sandbox, vlastní CSP)
 *   POST /email/:id/znovu  vrátí chybný/zrušený e-mail do fronty
 *   POST /email/:id/zrusit zruší čekající e-mail
 *
 * E-maily do fronty zařazují ostatní služby přes db.ts (registrace na webu, zrušení akce v administraci).
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { LoginThrottle, clientIp } from "./throttle";
import {
  migrate,
  dbTarget,
  createSession,
  isValidSession,
  deleteSession,
  claimNextEmail,
  markEmailSent,
  markEmailFailed,
  requeueStaleEmails,
  enqueueReminders,
  purgeOldEmails,
  emailCounts,
  listEmails,
  getEmail,
  retryEmail,
  cancelEmail,
  EMAIL_STATUSES,
  type EmailStatus,
  type EmailFull,
  type EmailRow,
} from "./db";
import { Safe, html, renderPage, redirect } from "./html";
import { MAIL_KIND_LABELS } from "./mail-templates";
import { sendMail, parseAddress, SmtpError, type SmtpConfig, type Address } from "./smtp";
import { localNow, addDays } from "./time";

// ---------- konfigurace ----------

const env = process.env;
function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}
function intEnv(name: string, def: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) fail(`${name} musí být celé číslo ${min}–${max}.`);
  return n;
}

const PASSWORD = env.FRONTA_PASSWORD || "";
if (!PASSWORD) fail("Chybí FRONTA_PASSWORD – bez něj se do přehledu fronty nikdo nepřihlásí.");

const SITE = env.SITE_TITLE?.trim() || "Akce";
const TRANSPORT = (env.MAIL_TRANSPORT?.trim() || "log") as "smtp" | "log";
if (TRANSPORT !== "smtp" && TRANSPORT !== "log") fail("MAIL_TRANSPORT musí být smtp nebo log.");

let FROM: Address = { email: "noreply@localhost", name: SITE };
if (env.MAIL_FROM?.trim()) {
  const a = parseAddress(env.MAIL_FROM);
  if (!a) fail("MAIL_FROM má neplatný formát (čekám „Jméno <adresa@domena.cz>“ nebo „adresa@domena.cz“).");
  FROM = { email: a.email, name: a.name ?? SITE };
} else if (TRANSPORT === "smtp") {
  fail("Chybí MAIL_FROM (adresa schránky, ze které se posílá).");
}

const REPLY_TO = env.MAIL_REPLY_TO?.trim() ? parseAddress(env.MAIL_REPLY_TO) : null;
if (env.MAIL_REPLY_TO?.trim() && !REPLY_TO) fail("MAIL_REPLY_TO má neplatný formát.");

/** Staging: vše se skutečně odešle, ale jen na tuto adresu. */
const REDIRECT_TO = env.MAIL_REDIRECT_TO?.trim() ? parseAddress(env.MAIL_REDIRECT_TO)?.email ?? null : null;
if (env.MAIL_REDIRECT_TO?.trim() && !REDIRECT_TO) fail("MAIL_REDIRECT_TO má neplatný formát.");

let SMTP: SmtpConfig | null = null;
if (TRANSPORT === "smtp") {
  const secure = (env.SMTP_SECURE?.trim() || "tls") as SmtpConfig["secure"];
  if (!["tls", "starttls", "none"].includes(secure)) fail("SMTP_SECURE musí být tls, starttls nebo none.");
  if (!env.SMTP_HOST?.trim()) fail("Chybí SMTP_HOST (při MAIL_TRANSPORT=smtp).");
  if (env.SMTP_USER && !env.SMTP_PASSWORD) fail("Je nastavený SMTP_USER, ale chybí SMTP_PASSWORD.");
  SMTP = {
    host: env.SMTP_HOST.trim(),
    port: intEnv("SMTP_PORT", secure === "tls" ? 465 : secure === "starttls" ? 587 : 25, 1, 65535),
    secure,
    user: env.SMTP_USER?.trim() || undefined,
    password: env.SMTP_PASSWORD,
    helo: env.SMTP_HELO?.trim() || undefined,
  };
}

/** Od kolika hodin místního času (time.ts) den před akcí jdou připomínky. */
const REMINDER_HOUR = intEnv("REMINDER_HOUR", 9, 0, 23);
const RETENTION_DAYS = intEnv("MAIL_RETENTION_DAYS", 180, 1, 3650);
/** Pauza mezi dvěma odeslanými e-maily (ať hromadné zrušení akce nenarazí na limit schránky). */
const SEND_INTERVAL_MS = intEnv("MAIL_SEND_INTERVAL_MS", TRANSPORT === "smtp" ? 1000 : 0, 0, 600_000);
const POLL_MS = 2000;
const SESSION_DAYS = 7;
const COOKIE = "fsid";

const modeText =
  TRANSPORT === "log"
    ? "nasucho (nic se neodesílá)"
    : `SMTP ${SMTP!.host}:${SMTP!.port} (${SMTP!.secure}${SMTP!.user ? `, ${SMTP!.user}` : ""})${REDIRECT_TO ? `, vše přesměrováno na ${REDIRECT_TO}` : ""}`;

try {
  await migrate();
} catch (e) {
  console.error(`Nepodařilo se připojit k databázi nebo vytvořit tabulky: ${(e as Error)?.message ?? e}`);
  process.exit(1);
}

// ---------- worker ----------

/** Odešle jeden e-mail, vrátí použitý transport (uloží se k e-mailu). */
async function deliver(m: EmailFull): Promise<string> {
  if (TRANSPORT === "log") {
    console.log(`[nasucho] #${m.id} ${m.kind} → ${m.to_email}: ${m.subject}`);
    return "log";
  }
  await sendMail(
    SMTP!,
    {
      from: FROM,
      to: { email: REDIRECT_TO ?? m.to_email, name: m.to_name },
      replyTo: REPLY_TO,
      subject: REDIRECT_TO ? `[pro ${m.to_email}] ${m.subject}` : m.subject,
      text: m.body_text,
      html: m.body_html,
      headers: { "X-Mailer": "Moje akce", ...(REDIRECT_TO ? { "X-Original-To": m.to_email } : {}) },
    },
  );
  console.log(`Odesláno #${m.id} ${m.kind} → ${REDIRECT_TO ? `${REDIRECT_TO} (místo ${m.to_email})` : m.to_email}`);
  return REDIRECT_TO ? "redirect" : "smtp";
}

async function workLoop() {
  for (;;) {
    let m: EmailFull | null;
    try {
      m = await claimNextEmail();
    } catch (e) {
      console.error("Fronta: nelze číst z databáze:", (e as Error)?.message ?? e);
      await Bun.sleep(5000);
      continue;
    }
    if (!m) {
      await Bun.sleep(POLL_MS);
      continue;
    }
    try {
      await markEmailSent(m.id, await deliver(m));
    } catch (e) {
      const permanent = e instanceof SmtpError && e.permanent;
      const msg = (e as Error)?.message ?? String(e);
      console.error(`Neodesláno #${m.id} → ${m.to_email} (${permanent ? "trvalá chyba" : "zkusí se znovu"}): ${msg}`);
      await markEmailFailed(m.id, msg, permanent).catch((err) => console.error("Nelze uložit chybu:", err));
    }
    if (SEND_INTERVAL_MS) await Bun.sleep(SEND_INTERVAL_MS);
  }
}

let lastPurge = 0;
async function schedule() {
  try {
    const stale = await requeueStaleEmails();
    if (stale) console.log(`Vráceno do fronty po přerušení: ${stale}`);
    const now = localNow();
    if (now.hour >= REMINDER_HOUR) {
      const reminders = await enqueueReminders(now.date, addDays(now.date, 1), addDays(now.date, 2));
      if (reminders) console.log(`Zařazeno připomínek na zítřek (${addDays(now.date, 1)}): ${reminders}`);
    }
    if (Date.now() - lastPurge > 60 * 60 * 1000) {
      lastPurge = Date.now();
      const purged = await purgeOldEmails(RETENTION_DAYS);
      if (purged) console.log(`Smazáno starých e-mailů: ${purged}`);
    }
  } catch (e) {
    console.error("Plánovač fronty selhal:", (e as Error)?.message ?? e);
  }
}

// ---------- přihlášení ----------

const sha = (s: string) => createHash("sha256").update(s).digest();
const safeEqual = (a: string, b: string) => timingSafeEqual(sha(a), sha(b));

const isHttps = (req: Request) =>
  req.headers.get("x-forwarded-proto") === "https" || new URL(req.url).protocol === "https:";

const isLoggedIn = (req: Bun.BunRequest<any>) => isValidSession(req.cookies.get(COOKIE), "fronta");

const throttle = new LoginThrottle("fronta");

// ---------- HTML ----------

const STATUS_LABELS: Record<EmailStatus, string> = {
  queued: "Čeká",
  sending: "Odesílá se",
  sent: "Odesláno",
  failed: "Chyba",
  cancelled: "Zrušeno",
};

/** Stránka s detailem vkládá náhled e-mailu v <iframe> ze stejného původu. */
const CSP_WITH_FRAME =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; frame-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

function page(title: string, body: Safe, opts: { status?: number; loggedIn?: boolean; headers?: Record<string, string> } = {}) {
  const header = html`<a href="/">Fronta e-mailů</a>${
    opts.loggedIn
      ? html`<form method="post" action="/logout" class="inline"><button type="submit" class="link">Odhlásit</button></form>`
      : ""
  }`;
  return renderPage(`${title} – Fronta e-mailů`, header, body, opts.status ?? 200, {
    "Cache-Control": "no-store",
    ...opts.headers,
  });
}

/** `2026-12-07 09:00:12` (místní čas z db.ts) → „7. 12. 2026 9:00“. */
function stamp(s: string | null) {
  if (!s) return "–";
  const [date, time] = s.split(" ");
  const [y, m, d] = date.split("-").map(Number);
  return `${d}. ${m}. ${y} ${Number(time.slice(0, 2))}:${time.slice(3, 5)}`;
}

const badge = (m: EmailRow) =>
  html`<span class="badge ${m.status}">${STATUS_LABELS[m.status]}</span>${
    m.status === "sent" && m.transport === "log" ? html` <span class="badge dry" title="Nic neodešlo – režim nasucho">nasucho</span>` : ""
  }${m.status === "sent" && m.transport === "redirect" ? html` <span class="badge dry" title="Odešlo na MAIL_REDIRECT_TO">přesměrováno</span>` : ""}`;

const recipient = (m: EmailRow) => (m.to_name ? `${m.to_name} <${m.to_email}>` : m.to_email);

const modeNotice = () =>
  TRANSPORT === "log"
    ? html`<p class="notice small"><strong>Režim nasucho:</strong> e-maily se neodesílají, jen se označí jako odeslané.</p>`
    : html`<p class="notice small">Odesílá se přes ${modeText}.</p>`;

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
  <h1>Fronta e-mailů</h1>
  ${error ? html`<p class="notice err" role="alert">${error}</p>` : ""}
  <label>Heslo <input name="password" type="password" autocomplete="current-password" required autofocus></label>
  <button type="submit">Přihlásit</button>
</form>`,
    { status: error ? 401 : 200 },
  );
}

async function overviewPage(status: EmailStatus | null) {
  const [counts, emails] = await Promise.all([emailCounts(), listEmails(status)]);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const tab = (s: EmailStatus | null, label: string, n: number) =>
    html`<a href="${s ? `/?stav=${s}` : "/"}"${s === status ? new Safe(' class="active" aria-current="page"') : ""}>${label} <span class="n">${n}</span></a>`;

  const items = emails.map(
    (m) => html`<li><a class="card mail" href="/email/${m.id}">
  <span class="row"><strong class="subject">${m.subject}</strong><span>${badge(m)}</span></span>
  <span class="meta"><span>${recipient(m)}</span><span>${MAIL_KIND_LABELS[m.kind]}</span></span>
  <span class="small">${
    m.status === "sent"
      ? `Odesláno ${stamp(m.sent_at)}`
      : m.status === "queued" && m.attempts > 0
        ? `Další pokus ${stamp(m.next_attempt_at)} (pokusů: ${m.attempts})`
        : `Zařazeno ${stamp(m.created_at)}`
  }${m.last_error && m.status !== "sent" ? html` · <span class="err-text">${m.last_error.split("\n")[0]}</span>` : ""}</span>
</a></li>`,
  );

  return page(
    "Přehled",
    html`<h1>Fronta e-mailů</h1>
${modeNotice()}
<nav class="pills">${tab(null, "Vše", total)}${EMAIL_STATUSES.map((s) => tab(s, STATUS_LABELS[s], counts[s]))}</nav>
${items.length ? html`<ul class="events">${items}</ul>` : html`<p class="empty">Nic tu není.</p>`}
${emails.length >= 200 ? html`<p class="small">Zobrazeno posledních 200.</p>` : ""}`,
    // Přehled se sám obnovuje, ať je vidět, jak fronta ubývá.
    { loggedIn: true, headers: { Refresh: "15" } },
  );
}

function detailPage(m: EmailFull) {
  const fact = (label: string, value: unknown) => html`<dt>${label}</dt><dd>${value}</dd>`;
  return page(
    m.subject,
    html`<p class="back"><a href="/">← Zpět na frontu</a></p>
<h1>${m.subject}</h1>
<dl class="facts">
  ${fact("Stav", badge(m))}
  ${fact("Komu", recipient(m))}
  ${fact("Druh", MAIL_KIND_LABELS[m.kind])}
  ${fact("Akce", m.event_title ?? (m.event_id ? `#${m.event_id}` : "smazaná"))}
  ${fact("Zařazeno", stamp(m.created_at))}
  ${m.sent_at ? fact("Odesláno", stamp(m.sent_at)) : ""}
  ${fact("Pokusů", m.attempts)}
  ${m.status === "queued" ? fact("Další pokus", stamp(m.next_attempt_at)) : ""}
  ${m.last_error ? fact(m.status === "sent" ? "Poslední chyba" : "Chyba", html`<span class="err-text">${m.last_error}</span>`) : ""}
</dl>
<div class="actions">
  ${
    m.retryable
      ? html`<form method="post" action="/email/${m.id}/znovu"><button type="submit">Poslat znovu</button></form>`
      : ""
  }
  ${
    m.status === "queued"
      ? html`<form method="post" action="/email/${m.id}/zrusit"><button type="submit" class="secondary">Zrušit odeslání</button></form>`
      : ""
  }
</div>
<iframe class="preview" src="/email/${m.id}/nahled" sandbox title="Náhled e-mailu"></iframe>
<details class="mail-text"><summary>Textová verze</summary><pre>${m.body_text}</pre></details>`,
    { loggedIn: true, headers: { "Content-Security-Policy": CSP_WITH_FRAME } },
  );
}

// ---------- handlery ----------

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

function auth(fn: (req: Bun.BunRequest<any>) => Promise<Response>) {
  return safe(async (req) => ((await isLoggedIn(req)) ? fn(req) : redirect("/")));
}

const notFound = () =>
  page("Nenalezeno", html`<h1>E-mail nenalezen</h1><p><a href="/">← Zpět na frontu</a></p>`, { status: 404, loggedIn: true });

function parseId(raw: string): number | null {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 && id <= 4294967295 ? id : null;
}

async function loadEmail(req: Bun.BunRequest<any>) {
  const id = parseId(req.params.id);
  return id ? await getEmail(id) : null;
}

// ---------- server ----------

const server = Bun.serve({
  port: Number(env.PORT ?? 3003),
  development: env.NODE_ENV !== "production",
  routes: {
    "/": {
      GET: safe(async (req) => {
        const q = new URL(req.url).searchParams;
        if (!(await isLoggedIn(req))) return loginPage(loginError(q));
        const stav = q.get("stav");
        return overviewPage(EMAIL_STATUSES.includes(stav as EmailStatus) ? (stav as EmailStatus) : null);
      }),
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
        const token = await createSession(SESSION_DAYS, "fronta");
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

    "/email/:id": {
      GET: auth(async (req) => {
        const m = await loadEmail(req);
        return m ? detailPage(m) : notFound();
      }),
    },

    // HTML e-mailu: v sandboxu, bez skriptů a bez načítání čehokoli zvenku.
    "/email/:id/nahled": {
      GET: auth(async (req) => {
        const m = await loadEmail(req);
        if (!m) return new Response("Nenalezeno.", { status: 404 });
        return new Response(m.body_html, {
          headers: {
            "Content-Type": "text/html;charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox; frame-ancestors 'self'",
          },
        });
      }),
    },

    "/email/:id/znovu": {
      POST: auth(async (req) => {
        const id = parseId(req.params.id);
        if (!id) return notFound();
        await retryEmail(id);
        return redirect(`/email/${id}`);
      }),
    },

    "/email/:id/zrusit": {
      POST: auth(async (req) => {
        const id = parseId(req.params.id);
        if (!id) return notFound();
        await cancelEmail(id);
        return redirect(`/email/${id}`);
      }),
    },

    "/favicon.ico": new Response(null, { status: 204 }),
  },
  fetch: () => redirect("/"),
});

console.log(`Moje akce – fronta e-mailů běží na ${server.url} (DB ${dbTarget}, odesílání: ${modeText}, připomínky od ${REMINDER_HOUR}:00)`);
if (TRANSPORT === "log") console.warn("MAIL_TRANSPORT není smtp – e-maily se NEODESÍLAJÍ, jen se označí jako odeslané.");

await schedule();
setInterval(schedule, 60 * 1000);
void workLoop();
