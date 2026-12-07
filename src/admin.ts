/**
 * Administrace „Moje akce“ (s přihlášením). Spouští se jako samostatná služba:
 *   bun src/admin.ts   (výchozí port 3001)
 * Veřejný web s registracemi je src/web.ts, obě služby sdílejí databázi přes src/db.ts.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { LoginThrottle, clientIp } from "./throttle";
import {
  STATUSES,
  MAX_LEN,
  migrate,
  listEvents,
  getEvent,
  createEvent,
  updateEvent,
  deleteEvent,
  createSession,
  isValidSession,
  deleteSession,
  deleteExpiredSessions,
  listRegistrations,
  deleteRegistration,
  dbTarget,
  type EventInput,
  type Status,
} from "./db";

// ---------- konfigurace ----------

const ADMIN_USER = process.env.ADMIN_USER;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_USER || !ADMIN_PASSWORD) {
  console.error("Chybí ADMIN_USER nebo ADMIN_PASSWORD – bez nich se nejde přihlásit.");
  process.exit(1);
}

const DEV = process.env.NODE_ENV !== "production";
const SESSION_DAYS = Number(process.env.SESSION_DAYS ?? 30);
const COOKIE = "sid";
/** Základní adresa veřejného webu (src/web.ts) pro odkazy na stránky akcí, např. https://akce.example.cz */
const PUBLIC_URL = (process.env.PUBLIC_URL ?? "").trim().replace(/\/+$/, "") || null;

try {
  await migrate();
} catch (e) {
  console.error(`Nepodařilo se připojit k databázi nebo vytvořit tabulky: ${(e as Error)?.message ?? e}`);
  process.exit(1);
}

// Prošlé sessions (i revizorovy) uklízíme při startu a pak každou hodinu.
async function cleanupSessions() {
  try {
    await deleteExpiredSessions();
  } catch (e) {
    console.error("Úklid sessions selhal:", e);
  }
}
await cleanupSessions();
setInterval(cleanupSessions, 60 * 60 * 1000);

// ---------- stránky ----------
//
// HTML import by Bun servíroval sám a nedal by se schovat za přihlášení. Stránky proto
// sestavíme vestavěným Bun.build do paměti a vracíme je z vlastních handlerů.
// V dev režimu se sestavují znovu při každém načtení stránky (změny bez restartu).

type Page = { html: string; assets: Map<string, Blob> };

async function build(entry: string): Promise<Page> {
  const res = await Bun.build({
    entrypoints: [entry],
    minify: !DEV,
    publicPath: "/",
    naming: { entry: "[name].[ext]", chunk: "assets/[name]-[hash].[ext]", asset: "assets/[name]-[hash].[ext]" },
  });
  if (!res.success) throw new AggregateError(res.logs, `Sestavení ${entry} selhalo`);
  let html = "";
  const assets = new Map<string, Blob>();
  for (const out of res.outputs) {
    const path = out.path.replace(/^\.\//, "/");
    if (path.endsWith(".html")) html = await out.text();
    else assets.set(path, out);
  }
  return { html, assets };
}

let cache: Promise<{ app: Page; login: Page }> | null = null;
function pages() {
  if (DEV || !cache) {
    cache = Promise.all([build("public/index.html"), build("public/login.html")]).then(([app, login]) => ({ app, login }));
    cache.catch(() => (cache = null));
  }
  return cache;
}
await pages(); // chyba v HTML/CSS/JS se ukáže hned při startu

const htmlResponse = (html: string) =>
  new Response(html, { headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store" } });

// ---------- přihlášení ----------

const sha = (s: string) => createHash("sha256").update(s).digest();
/** Porovnání v konstantním čase (přes hash, aby nevadila různá délka). */
const safeEqual = (a: string, b: string) => timingSafeEqual(sha(a), sha(b));

const isLoggedIn = (req: Bun.BunRequest<any>) => isValidSession(req.cookies.get(COOKIE), "admin");

const throttle = new LoginThrottle("admin");

/** Za proxy VPS Centra je HTTPS ukončené před kontejnerem – poznáme ho z hlavičky. */
const isHttps = (req: Request) =>
  req.headers.get("x-forwarded-proto") === "https" || new URL(req.url).protocol === "https:";

const redirect = (to: string) => new Response(null, { status: 303, headers: { Location: to } });

// ---------- validace ----------

const json = (data: unknown, status = 200) => Response.json(data, { status });
const error = (message: string, status = 400) => json({ error: message }, status);

class ValidationError extends Error {}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?)?$/;

function isRealDate(s: string) {
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  // DATETIME v MySQL začíná rokem 1000.
  return y >= 1000 && dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function str(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === "" ? null : s;
}

function maxLen(value: string | null, max: number, label: string) {
  if (value && value.length > max) throw new ValidationError(`${label} může mít nejvýš ${max} znaků.`);
  return value;
}

/** Ověří a normalizuje vstup. `base` = stávající záznam (pro PATCH). */
function validate(body: any, base?: EventInput): EventInput {
  if (!body || typeof body !== "object") throw new ValidationError("Neplatné JSON tělo.");
  const pick = <K extends keyof EventInput>(k: K) => (k in body ? body[k] : base?.[k]);

  const title = maxLen(str(pick("title")), MAX_LEN.title, "Název");
  if (!title) throw new ValidationError("Název je povinný.");

  const starts_at = str(pick("starts_at"));
  if (!starts_at || !DATE_RE.test(starts_at))
    throw new ValidationError("Datum musí být ve formátu YYYY-MM-DD nebo YYYY-MM-DDTHH:MM.");
  if (!isRealDate(starts_at)) throw new ValidationError("Takové datum neexistuje.");

  const capRaw = pick("capacity");
  let capacity: number | null = null;
  if (capRaw !== null && capRaw !== undefined && capRaw !== "") {
    capacity = Number(capRaw);
    if (!Number.isInteger(capacity) || capacity < 0)
      throw new ValidationError("Kapacita musí být nezáporné celé číslo.");
    if (capacity > 4294967295) throw new ValidationError("Kapacita je příliš velká.");
  }

  const status = (str(pick("status")) ?? "planned") as Status;
  if (!STATUSES.includes(status))
    throw new ValidationError(`Stav musí být jeden z: ${STATUSES.join(", ")}.`);

  return {
    title,
    starts_at,
    place: maxLen(str(pick("place")), MAX_LEN.place, "Místo"),
    capacity,
    status,
    note: maxLen(str(pick("note")), MAX_LEN.note, "Poznámka"),
    is_public: bool(pick("is_public"), "Veřejná"),
  };
}

function bool(v: unknown, label: string): boolean {
  if (v === undefined || v === null || v === "") return false;
  if (v === true || v === 1 || v === "1" || v === "true" || v === "on") return true;
  if (v === false || v === 0 || v === "0" || v === "false") return false;
  throw new ValidationError(`${label} musí být true nebo false.`);
}

/** Hodnota buňky CSV. Uvozovky se zdvojí; vzorce (=, +, -, @) se zneškodní apostrofem, ať je Excel nespustí. */
function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[";\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

function parseId(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0 || id > 4294967295) throw new ValidationError("Neplatné ID.");
  return id;
}

async function readBody(req: Request) {
  try {
    return await req.json();
  } catch {
    throw new ValidationError("Neplatné JSON tělo.");
  }
}

/** Obal API handleru: vyžaduje přihlášení a mapuje chyby na JSON. */
function handle(fn: (req: Bun.BunRequest<any>) => Promise<Response>) {
  return async (req: Bun.BunRequest<any>) => {
    try {
      if (!(await isLoggedIn(req))) return error("Nejsi přihlášený.", 401);
      return await fn(req);
    } catch (e) {
      if (e instanceof ValidationError) return error(e.message, 400);
      console.error(e);
      return error("Interní chyba serveru.", 500);
    }
  };
}

/** Obal handleru stránek: chyby (např. výpadek DB) vrátí jako 500 bez stack trace. */
function page(fn: (req: Bun.BunRequest<any>) => Promise<Response>) {
  return async (req: Bun.BunRequest<any>) => {
    try {
      return await fn(req);
    } catch (e) {
      console.error(e);
      return new Response("Interní chyba serveru.", { status: 500 });
    }
  };
}

// ---------- server ----------

const server = Bun.serve({
  port: Number(process.env.PORT ?? 3001),
  development: DEV,
  routes: {
    "/": {
      GET: page(async (req) => {
        if (!(await isLoggedIn(req))) return redirect("/login");
        return htmlResponse((await pages()).app.html);
      }),
    },

    "/login": {
      GET: page(async (req) => {
        if (await isLoggedIn(req)) return redirect("/");
        return htmlResponse((await pages()).login.html);
      }),
      POST: page(async (req) => {
        const form = await req.formData().catch(() => null);
        const user = String(form?.get("user") ?? "");
        const pass = String(form?.get("password") ?? "");
        // Obě porovnání vždy, ať odpověď neprozradí, jestli sedělo aspoň jméno.
        const res = throttle.attempt(clientIp(req, server), () => {
          const okUser = safeEqual(user, ADMIN_USER);
          const okPass = safeEqual(pass, ADMIN_PASSWORD);
          return okUser && okPass;
        });
        if (!res.ok) {
          if (res.locked) return redirect(`/login?zamceno=${res.minutes}`);
          await Bun.sleep(1000); // zpomalí hádání hesla
          return redirect("/login?chyba=1");
        }
        const token = await createSession(SESSION_DAYS);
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

    "/logout": page(async (req) => {
      const token = req.cookies.get(COOKIE);
      if (token) await deleteSession(token);
      req.cookies.delete({ name: COOKIE, path: "/" });
      return redirect("/login");
    }),

    // CSS/JS sestavených stránek. Assety přihlašovací stránky jsou veřejné, ostatní jen po přihlášení.
    "/assets/*": page(async (req) => {
      const path = new URL(req.url).pathname;
      const { app, login } = await pages();
      const pub = login.assets.get(path);
      if (pub) return new Response(pub);
      if (!(await isLoggedIn(req))) return new Response("Nejsi přihlášený.", { status: 401 });
      const asset = app.assets.get(path);
      return asset ? new Response(asset) : new Response("Nenalezeno.", { status: 404 });
    }),

    "/api/config": {
      GET: handle(async () => json({ public_url: PUBLIC_URL })),
    },

    "/api/events": {
      GET: handle(async (req) => {
        const status = new URL(req.url).searchParams.get("status");
        if (status && !STATUSES.includes(status as Status)) return error("Neznámý stav.");
        return json(await listEvents((status as Status) || undefined));
      }),
      POST: handle(async (req) => json(await createEvent(validate(await readBody(req))), 201)),
    },

    "/api/events/:id": {
      GET: handle(async (req) => {
        const ev = await getEvent(parseId(req.params.id));
        return ev ? json(ev) : error("Akce nenalezena.", 404);
      }),
      PATCH: handle(async (req) => {
        const id = parseId(req.params.id);
        const existing = await getEvent(id);
        if (!existing) return error("Akce nenalezena.", 404);
        const updated = await updateEvent(id, validate(await readBody(req), existing));
        return json(updated);
      }),
      DELETE: handle(async (req) => {
        const ok = await deleteEvent(parseId(req.params.id));
        return ok ? new Response(null, { status: 204 }) : error("Akce nenalezena.", 404);
      }),
    },

    "/api/events/:id/registrations": {
      GET: handle(async (req) => {
        const id = parseId(req.params.id);
        if (!(await getEvent(id))) return error("Akce nenalezena.", 404);
        return json(await listRegistrations(id));
      }),
    },

    // Export pro Excel: středník jako oddělovač a BOM, aby česká verze otevřela UTF-8 správně.
    "/api/events/:id/registrations.csv": {
      GET: handle(async (req) => {
        const id = parseId(req.params.id);
        const ev = await getEvent(id);
        if (!ev) return error("Akce nenalezena.", 404);
        const rows = [
          ["Jméno", "E-mail", "Kód", "Registrace", "Dorazil"],
          ...(await listRegistrations(id)).map((r) => [r.name, r.email, r.code, r.created_at, r.checked_in_at ?? ""]),
        ];
        const body = "\uFEFF" + rows.map((r) => r.map(csvCell).join(";")).join("\r\n") + "\r\n";
        return new Response(body, {
          headers: {
            "Content-Type": "text/csv;charset=utf-8",
            "Content-Disposition": `attachment; filename="registrace-${ev.slug}.csv"`,
            "Cache-Control": "no-store",
          },
        });
      }),
    },

    "/api/registrations/:id": {
      DELETE: handle(async (req) => {
        const ok = await deleteRegistration(parseId(req.params.id));
        return ok ? new Response(null, { status: 204 }) : error("Registrace nenalezena.", 404);
      }),
    },

    "/api/*": handle(async () => error("Nenalezeno.", 404)),
  },

  // Ostatní cesty: nepřihlášeného pošleme na /login, přihlášenému 404.
  fetch: async (req) => {
    try {
      const token = new Bun.CookieMap(req.headers.get("cookie") ?? "").get(COOKIE);
      if (!(await isValidSession(token, "admin"))) return redirect("/login");
    } catch (e) {
      console.error(e);
      return new Response("Interní chyba serveru.", { status: 500 });
    }
    return new Response("Nenalezeno.", { status: 404 });
  },
});

console.log(`Moje akce – administrace běží na ${server.url} (DB ${dbTarget}, veřejný web ${PUBLIC_URL ?? "PUBLIC_URL nenastavená"})`);
