/**
 * Integrační test celé aplikace: dočasná databáze, všechny čtyři služby (admin, web, check, mail)
 * spuštěné najednou jako skutečné procesy, průchod přes HTTP. Nic se neodesílá (MAIL_TRANSPORT=log),
 * SMTP klient se zkouší proti falešnému serveru v tomto procesu.
 *
 *   TEST_DB_USER=… TEST_DB_PASSWORD=… TEST_DB_SOCKET=/run/mysqld/mysqld.sock bun test tests/
 *
 * Proměnné: TEST_DB_USER, TEST_DB_PASSWORD (povinné, Bun.SQL neumí unix_socket auth),
 * TEST_DB_SOCKET nebo TEST_DB_HOST (+ TEST_DB_PORT), TEST_DB_PREFIX (výchozí „nahranekodu_ci“).
 * Uživatel musí smět zakládat databáze s tímto prefixem. Databáze se na konci smaže.
 * bin/deploy je doplní z .env.staging.
 *
 * Testovací DB se připravuje přímo přes Bun.SQL (backdating registrací apod.) – pravidlo
 * „všechno SQL v db.ts“ platí pro aplikaci, ne pro test.
 */
import { describe, test, expect, beforeAll, afterAll, setDefaultTimeout } from "bun:test";
import { SQL } from "bun";
import { sendMail, SmtpError } from "../src/smtp";
import { localNow, addDays } from "../src/time";

setDefaultTimeout(30_000);

const ROOT = new URL("..", import.meta.url).pathname;
const env = process.env;
const DB_USER = env.TEST_DB_USER;
const DB_PASSWORD = env.TEST_DB_PASSWORD;
if (!DB_USER || !DB_PASSWORD) throw new Error("Nastav TEST_DB_USER a TEST_DB_PASSWORD (a TEST_DB_SOCKET nebo TEST_DB_HOST).");
const DB_SOCKET = env.TEST_DB_SOCKET;
const DB_HOST = env.TEST_DB_HOST ?? "127.0.0.1";
const DB_PORT = Number(env.TEST_DB_PORT ?? 3306);
const DB_NAME = `${env.TEST_DB_PREFIX ?? "nahranekodu_ci"}_${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
if (!/^[A-Za-z0-9_]+$/.test(DB_NAME)) throw new Error(`Neplatné jméno testovací DB: ${DB_NAME}`);

const conn = (database?: string) =>
  new SQL({
    adapter: "mysql",
    ...(DB_SOCKET ? { socket: DB_SOCKET } : { hostname: DB_HOST, port: DB_PORT }),
    username: DB_USER,
    password: DB_PASSWORD,
    // Bez databáze by se Bun připojil k `mysql`; information_schema smí každý uživatel.
    database: database ?? "information_schema",
  });

const PW = { admin: "test-admin", revizor: "test-revizor", fronta: "test-fronta" };

function freePort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response() });
  const p = s.port!;
  s.stop(true);
  return p;
}

const SERVICES = { web: "web", admin: "admin", check: "revizor", mail: "mailer" } as const;
type Service = keyof typeof SERVICES;
const port = Object.fromEntries(Object.keys(SERVICES).map((k) => [k, freePort()])) as Record<Service, number>;
const url = (s: Service, path = "/") => `http://127.0.0.1:${port[s]}${path}`;

const procs: Bun.Subprocess[] = [];
const logs: Record<string, string> = {};
let db: SQL;
let dbCreated = false;

function startService(s: Service) {
  const p = Bun.spawn(["bun", "--no-env-file", `src/${SERVICES[s]}.ts`], {
    cwd: ROOT,
    env: {
      PATH: env.PATH ?? "",
      HOME: env.HOME ?? "",
      NODE_ENV: "production",
      PORT: String(port[s]),
      DB_USER,
      DB_PASSWORD,
      DB_NAME,
      ...(DB_SOCKET ? { DB_SOCKET } : { DB_HOST: `${DB_HOST}:${DB_PORT}` }),
      ADMIN_USER: "admin",
      ADMIN_PASSWORD: PW.admin,
      REVIZOR_PASSWORD: PW.revizor,
      FRONTA_PASSWORD: PW.fronta,
      PUBLIC_URL: url("web").replace(/\/$/, ""),
      SITE_TITLE: "Test akce",
      MAIL_TRANSPORT: "log",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  procs.push(p);
  logs[s] = "";
  for (const stream of [p.stdout, p.stderr]) {
    (async () => {
      for await (const chunk of stream as ReadableStream<Uint8Array>) logs[s] += new TextDecoder().decode(chunk);
    })();
  }
  return p;
}

async function waitUp(s: Service) {
  const until = Date.now() + 20_000;
  while (Date.now() < until) {
    try {
      await fetch(url(s), { redirect: "manual" });
      return;
    } catch {
      await Bun.sleep(150);
    }
  }
  throw new Error(`Služba ${s} nenaběhla.\n${logs[s]}`);
}

/** Jednoduchý cookie jar pro jednu „návštěvu“. */
class Client {
  cookies = new Map<string, string>();
  constructor(private service: Service) {}
  async req(path: string, init: RequestInit & { form?: Record<string, string>; json?: unknown } = {}) {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set("Cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    let body = init.body;
    if (init.form) body = new URLSearchParams(init.form);
    if (init.json !== undefined) {
      body = JSON.stringify(init.json);
      headers.set("Content-Type", "application/json");
    }
    const res = await fetch(url(this.service, path), { ...init, headers, body, redirect: "manual" });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return res;
  }
  async text(path: string, init: Parameters<Client["req"]>[1] = {}) {
    const res = await this.req(path, init);
    return { res, html: await res.text() };
  }
}

const admin = new Client("admin");
const site = new Client("web");
const revizor = new Client("check");
const fronta = new Client("mail");

/** Počká, až e-mail pro adresu (a druh) dorazí do stavu `status`. */
async function waitEmail(to: string, kind: string, status = "sent") {
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    const [row] = await db`SELECT * FROM emails WHERE to_email = ${to} AND kind = ${kind} ORDER BY id DESC LIMIT 1`;
    if (row && row.status === status) return row;
    await Bun.sleep(200);
  }
  const rows = await db`SELECT id, kind, to_email, status, last_error FROM emails`;
  throw new Error(`E-mail ${kind} pro ${to} nedošel do stavu ${status}. Fronta: ${JSON.stringify(rows)}\n${logs.mail}`);
}

async function register(slug: string, name: string, email: string, extra: Record<string, string> = {}) {
  return site.req(`/e/${slug}`, { method: "POST", form: { name, email, ...extra } });
}

/** `YYYY-MM-DDTHH:MM` posunuté o `minutes` od místního „teď“. */
function localInMinutes(minutes: number) {
  const now = localNow().datetime; // YYYY-MM-DD HH:MM:SS
  const d = new Date(`${now.replace(" ", "T")}Z`);
  d.setUTCMinutes(d.getUTCMinutes() + minutes);
  return d.toISOString().slice(0, 16);
}

beforeAll(async () => {
  const root = conn();
  await root.unsafe(`CREATE DATABASE \`${DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  dbCreated = true;
  await root.close();
  db = conn(DB_NAME);
  // Všechny služby najednou – migrace musí vydržet souběh (GET_LOCK).
  for (const s of Object.keys(SERVICES) as Service[]) startService(s);
  await Promise.all((Object.keys(SERVICES) as Service[]).map(waitUp));
});

afterAll(async () => {
  for (const p of procs) p.kill();
  await Promise.all(procs.map((p) => p.exited));
  await db?.close();
  if (dbCreated) {
    const root = conn();
    await root.unsafe(`DROP DATABASE IF EXISTS \`${DB_NAME}\``);
    await root.close();
  }
});

// ---------------------------------------------------------------------------

describe("start", () => {
  test("všechny služby běží a schéma je vytvořené", async () => {
    for (const p of procs) expect(p.exitCode).toBeNull();
    const tables = (await db`SHOW TABLES`).map((r: any) => Object.values(r)[0]);
    expect(tables).toEqual(expect.arrayContaining(["events", "registrations", "sessions", "emails"]));
  });
});

describe("administrace", () => {
  test("bez přihlášení: stránka přesměruje, API vrátí 401", async () => {
    const page = await admin.req("/");
    expect(page.status).toBe(303);
    expect(page.headers.get("location")).toBe("/login");
    expect((await admin.req("/api/events")).status).toBe(401);
  });

  test("špatné heslo neprojde, správné ano", async () => {
    const bad = await admin.req("/login", { method: "POST", form: { user: "admin", password: "x" } });
    expect(bad.headers.get("location")).toBe("/login?chyba=1");
    const ok = await admin.req("/login", { method: "POST", form: { user: "admin", password: PW.admin } });
    expect(ok.headers.get("location")).toBe("/");
    expect(admin.cookies.has("sid")).toBe(true);
    const { res, html } = await admin.text("/");
    expect(res.status).toBe(200);
    expect(html).toContain("Moje akce");
  });

  test("validace vstupu", async () => {
    for (const json of [{ title: "" , starts_at: "2030-01-01" }, { title: "X", starts_at: "2030-02-30" }, { title: "X", starts_at: "2030-01-01", status: "nic" }]) {
      const res = await admin.req("/api/events", { method: "POST", json });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBeString();
    }
  });
});

let futureSlug = "";
let futureId = 0;
let janaCode = "";

describe("veřejný web a registrace", () => {
  test("seznam ukáže jen nadcházející akce (podle pražského času)", async () => {
    const past = await (await admin.req("/api/events", { method: "POST", json: { title: "Už začala", starts_at: localInMinutes(-30), is_public: true } })).json();
    const future = await (await admin.req("/api/events", { method: "POST", json: { title: "Brzy <b>&</b>", starts_at: localInMinutes(30), place: "Klubovna", capacity: 2, is_public: true } })).json();
    futureSlug = future.slug;
    futureId = future.id;
    const { html } = await site.text("/");
    expect(html).toContain("Brzy &lt;b&gt;&amp;&lt;/b&gt;");
    expect(html).not.toContain("Už začala");
    expect((await register(past.slug, "X", "x@example.cz")).status).toBe(409);
  });

  test("registrace vrátí kód a potvrzení odejde (nasucho)", async () => {
    const res = await register(futureSlug, "Jana Nováková", "Jana@Example.cz");
    expect(res.status).toBe(303);
    const loc = res.headers.get("location")!;
    janaCode = /kod=(\d{6})/.exec(loc)![1];
    const { html } = await site.text(loc);
    expect(html).toContain(janaCode);

    const mail = await waitEmail("jana@example.cz", "confirm");
    expect(mail.transport).toBe("log");
    expect(mail.subject).toBe("Registrace potvrzena: Brzy <b>&</b>");
    expect(mail.body_text).toContain(janaCode);
    expect(mail.body_html).toContain(janaCode);
    expect(mail.body_html).toContain("Brzy &lt;b&gt;&amp;&lt;/b&gt;");
    expect(mail.body_html).toContain(`${url("web").replace(/\/$/, "")}/e/${futureSlug}`);
  });

  test("duplicita kód neprozradí, honeypot nic neuloží, kapacita platí", async () => {
    const dup = await register(futureSlug, "Jana", "jana@example.cz");
    const dupHtml = await dup.text();
    expect(dup.status).toBe(200);
    expect(dupHtml).toContain("už je na akci registrovaný");
    expect(dupHtml).not.toContain(janaCode);

    await register(futureSlug, "Robot", "robot@example.cz", { website: "spam" });
    expect(Number((await db`SELECT COUNT(*) AS n FROM registrations WHERE email = 'robot@example.cz'`)[0].n)).toBe(0);

    expect((await register(futureSlug, "Petr", "petr@example.cz")).status).toBe(303);
    expect((await register(futureSlug, "Navíc", "navic@example.cz")).status).toBe(409); // kapacita 2
  });

  test("admin vidí registrace s místním časem a CSV", async () => {
    const regs = await (await admin.req(`/api/events/${futureId}/registrations`)).json();
    expect(regs.map((r: any) => r.email)).toEqual(["jana@example.cz", "petr@example.cz"]);
    const diff = Math.abs(Date.parse(regs[0].created_at.replace(" ", "T")) - Date.parse(localNow().datetime.replace(" ", "T")));
    expect(diff).toBeLessThan(5 * 60 * 1000); // místní čas, ne UTC
    // res.text() by BOM při dekódování zahodil – kontrolujeme bajty.
    const bytes = new Uint8Array(await (await admin.req(`/api/events/${futureId}/registrations.csv`)).arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const csv = new TextDecoder().decode(bytes);
    expect(csv).toContain(`jana@example.cz;${janaCode}`);
  });
});

describe("kontrola vstupu (revizor)", () => {
  test("přihlášení, ověření kódu, potvrzení a opakované potvrzení", async () => {
    expect((await revizor.req(`/akce/${futureId}`)).status).toBe(303);
    await revizor.req("/login", { method: "POST", form: { password: PW.revizor } });
    expect(revizor.cookies.has("rsid")).toBe(true);
    // Session revizora nepustí do administrace.
    const cross = new Client("admin");
    cross.cookies.set("sid", revizor.cookies.get("rsid")!);
    expect((await cross.req("/api/events")).status).toBe(401);

    let { html } = await revizor.text(`/akce/${futureId}?kod=${janaCode.slice(0, 3)} ${janaCode.slice(3)}`);
    expect(html).toContain("Jana Nováková");
    const res = await revizor.req(`/akce/${futureId}/prichod`, { method: "POST", form: { kod: janaCode } });
    expect(res.headers.get("location")).toMatch(new RegExp(`/akce/${futureId}\\?ok=\\d+`));
    ({ html } = await revizor.text(`/akce/${futureId}?kod=${janaCode}`));
    expect(html).toContain("Už dorazil/a");
    // Čas příchodu v místním čase, ne v UTC.
    expect(/příchod potvrzen \d+\. \d+\. v (\d{2}):\d{2}/.exec(html)?.[1]).toBe(localNow().datetime.slice(11, 13));
    ({ html } = await revizor.text(`/akce/${futureId}?kod=000000`));
    expect(html).toContain("neexistuje");
  });
});

describe("ochrana přihlášení proti hádání hesla", () => {
  // Požadavky jdou z loopbacku, takže služby věří X-Forwarded-For (jako za reverzní proxy).
  const from = (ip: string) => ({ "X-Forwarded-For": `198.51.100.1, ${ip}` });

  test("po 5 chybách je IP zamčená i pro správné heslo, jiná IP projde", async () => {
    const attacker = new Client("check");
    // Souběžně – zámek musí platit i pro požadavky, které přijdou najednou.
    const bad = await Promise.all(
      Array.from({ length: 7 }, () => attacker.req("/login", { method: "POST", form: { password: "x" }, headers: from("203.0.113.7") })),
    );
    const locs = bad.map((r) => r.headers.get("location"));
    expect(locs.filter((l) => l === "/?chyba=1")).toHaveLength(5);
    expect(locs.filter((l) => l?.startsWith("/?zamceno="))).toHaveLength(2);

    const right = await attacker.req("/login", { method: "POST", form: { password: PW.revizor }, headers: from("203.0.113.7") });
    expect(right.headers.get("location")).toBe("/?zamceno=1");
    expect(attacker.cookies.has("rsid")).toBe(false);
    const { res, html } = await attacker.text("/?zamceno=1");
    expect(res.status).toBe(401);
    expect(html).toContain("Příliš mnoho chybných pokusů");

    const other = new Client("check");
    const ok = await other.req("/login", { method: "POST", form: { password: PW.revizor }, headers: from("203.0.113.8") });
    expect(ok.headers.get("location")).toBe("/");
    expect(other.cookies.has("rsid")).toBe(true);
  });

  test("administrace a fronta mají vlastní zámek", async () => {
    for (let i = 0; i < 5; i++) await admin.req("/login", { method: "POST", form: { user: "admin", password: "x" }, headers: from("203.0.113.9") });
    const locked = await admin.req("/login", { method: "POST", form: { user: "admin", password: PW.admin }, headers: from("203.0.113.9") });
    expect(locked.headers.get("location")).toBe("/login?zamceno=1");
    // Zámek administrace neplatí pro frontu.
    const f = new Client("mail");
    const ok = await f.req("/login", { method: "POST", form: { password: PW.fronta }, headers: from("203.0.113.9") });
    expect(ok.headers.get("location")).toBe("/");
  });
});

describe("fronta e-mailů – UI", () => {
  test("přihlášení, přehled, detail a náhled se sandboxem", async () => {
    expect((await fronta.req("/email/1")).status).toBe(303);
    await fronta.req("/login", { method: "POST", form: { password: PW.fronta } });
    const { res, html } = await fronta.text("/");
    expect(res.headers.get("refresh")).toBe("15");
    expect(html).toContain("Režim nasucho");
    expect(html).toContain("Registrace potvrzena: Brzy &lt;b&gt;&amp;&lt;/b&gt;");

    const [mail] = await db`SELECT id FROM emails WHERE to_email = 'jana@example.cz' AND kind = 'confirm'`;
    const detail = await fronta.text(`/email/${mail.id}`);
    expect(detail.res.headers.get("content-security-policy")).toContain("frame-src 'self'");
    expect(detail.html).toContain("nasucho");
    const preview = await fronta.req(`/email/${mail.id}/nahled`);
    expect(preview.headers.get("content-security-policy")).toContain("sandbox");
    expect(await preview.text()).toContain(janaCode);
  });
});

describe("zrušení akce", () => {
  test("rozešle e-maily všem registrovaným, web zavře registraci", async () => {
    const res = await admin.req(`/api/events/${futureId}`, { method: "PATCH", json: { status: "cancelled" } });
    expect((await res.json()).status).toBe("cancelled");
    const jana = await waitEmail("jana@example.cz", "cancel");
    await waitEmail("petr@example.cz", "cancel");
    expect(jana.subject).toBe("Akce zrušena: Brzy <b>&</b>");

    // Opakované uložení zrušené akce nic nového nepošle.
    await admin.req(`/api/events/${futureId}`, { method: "PATCH", json: { status: "cancelled", note: "znovu" } });
    await Bun.sleep(500);
    expect(Number((await db`SELECT COUNT(*) AS n FROM emails WHERE kind = 'cancel'`)[0].n)).toBe(2);

    expect((await site.text("/")).html).not.toContain("Brzy");
    expect((await site.text(`/e/${futureSlug}`)).html).toContain("Akce je zrušená");
    expect((await register(futureSlug, "Pozdě", "pozde@example.cz")).status).toBe(409);
  });
});

describe("připomínky", () => {
  test("den předem jen dříve registrovaným, bez duplicit", async () => {
    // Plánovač běží v mail službě každou minutu; ať se nečeká, zavoláme ho přes db.ts tady.
    process.env.DB_USER = DB_USER;
    process.env.DB_PASSWORD = DB_PASSWORD;
    process.env.DB_NAME = DB_NAME;
    if (DB_SOCKET) process.env.DB_SOCKET = DB_SOCKET;
    else process.env.DB_HOST = `${DB_HOST}:${DB_PORT}`;
    const appDb = await import("../src/db");

    const today = localNow().date;
    const ev = await (await admin.req("/api/events", { method: "POST", json: { title: "Zítra", starts_at: `${addDays(today, 1)}T18:00`, is_public: true } })).json();
    await register(ev.slug, "Dřív", "driv@example.cz");
    await register(ev.slug, "Dnes", "dnes@example.cz");
    await db`UPDATE registrations SET created_at = created_at - INTERVAL 2 DAY WHERE email = 'driv@example.cz'`;

    expect(await appDb.enqueueReminders(today, addDays(today, 1), addDays(today, 2))).toBe(1);
    expect(await appDb.enqueueReminders(today, addDays(today, 1), addDays(today, 2))).toBe(0);
    const mail = await waitEmail("driv@example.cz", "reminder");
    expect(mail.subject).toBe("Zítra: Zítra");
    expect(Number((await db`SELECT COUNT(*) AS n FROM emails WHERE kind = 'reminder'`)[0].n)).toBe(1);
    await appDb.close();
  });
});

describe("SMTP klient", () => {
  type St = { buf: string; inData: boolean; data: string; cmds: string[] };
  const received: { cmds: string[]; data: string }[] = [];
  let server: ReturnType<typeof Bun.listen<St>>;

  beforeAll(() => {
    server = Bun.listen<St>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(s) {
          s.data = { buf: "", inData: false, data: "", cmds: [] };
          s.write("220 fake ESMTP\r\n");
        },
        data(s, chunk) {
          const st = s.data;
          st.buf += new TextDecoder().decode(chunk);
          let i: number;
          while ((i = st.buf.indexOf("\r\n")) >= 0) {
            const line = st.buf.slice(0, i);
            st.buf = st.buf.slice(i + 2);
            if (st.inData) {
              if (line === ".") {
                st.inData = false;
                received.push({ cmds: st.cmds, data: st.data });
                s.write("250 queued\r\n");
              } else st.data += line + "\r\n";
              continue;
            }
            st.cmds.push(line);
            const u = line.toUpperCase();
            if (u.startsWith("EHLO")) s.write("250-fake\r\n250 AUTH PLAIN LOGIN\r\n");
            else if (u.startsWith("AUTH PLAIN")) {
              const [, , pass] = Buffer.from(line.split(" ")[2], "base64").toString().split("\0");
              s.write(pass === "secret" ? "235 ok\r\n" : "535 5.7.8 bad credentials\r\n");
            } else if (u.startsWith("MAIL FROM")) s.write("250 ok\r\n");
            else if (u.startsWith("RCPT TO")) {
              s.write(line.includes("bad@") ? "550 5.1.1 no such user\r\n" : line.includes("temp@") ? "451 4.7.1 later\r\n" : "250 ok\r\n");
            } else if (u === "DATA") {
              st.inData = true;
              s.write("354 go\r\n");
            } else if (u === "QUIT") {
              s.write("221 bye\r\n");
              s.end();
            } else s.write("502 ?\r\n");
          }
        },
      },
    });
  });
  afterAll(() => server?.stop(true));

  const cfg = (password = "secret") => ({ host: "127.0.0.1", port: server.port, secure: "none" as const, user: "akce@nahranekodu.cz", password });
  const msg = (to: string) => ({
    from: { email: "akce@nahranekodu.cz", name: "Moje akce – test" },
    to: { email: to, name: "Žofie\r\nBcc: evil@example.cz" },
    subject: "Žluťoučký kůň úpěl ďábelské ódy a předmět je dost dlouhý na více encoded-words",
    text: "Ahoj\n.tečka na začátku\n",
    html: "<p>Ahoj</p>",
  });

  test("odešle zprávu: AUTH, obálka, MIME, dot-stuffing, bez vložení hlaviček", async () => {
    await sendMail(cfg(), msg("ok@example.cz"));
    const { cmds, data } = received.at(-1)!;
    expect(cmds.some((c) => c.startsWith("AUTH PLAIN"))).toBe(true);
    expect(cmds).toContain("RCPT TO:<ok@example.cz>");
    expect(data).toMatch(/^Subject: =\?UTF-8\?B\?/m);
    expect(data).toContain("Content-Type: multipart/alternative");
    expect(data).not.toMatch(/^Bcc:/m); // CR/LF ze jména nesmí přidat hlavičku
    const text = data.split("Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n")[1].split("\r\n--")[0];
    expect(Buffer.from(text.replace(/\r\n/g, ""), "base64").toString()).toBe("Ahoj\n.tečka na začátku\n");
  });

  test("5xx je trvalá chyba, 4xx a výpadek dočasná", async () => {
    const err = async (p: Promise<unknown>) => p.then(() => null, (e) => e as SmtpError);
    const bad = await err(sendMail(cfg(), msg("bad@example.cz")));
    expect(bad).toBeInstanceOf(SmtpError);
    expect(bad!.permanent).toBe(true);
    expect((await err(sendMail(cfg("nope"), msg("ok@example.cz"))))!.permanent).toBe(true);
    expect((await err(sendMail(cfg(), msg("temp@example.cz"))))!.permanent).toBe(false);
    expect((await err(sendMail({ ...cfg(), port: freePort() }, msg("ok@example.cz"))))!.permanent).toBe(false);
  });
});

describe("konec", () => {
  test("žádná služba nespadla", () => {
    for (const p of procs) expect(p.exitCode).toBeNull();
    for (const [s, log] of Object.entries(logs)) expect(log, `log služby ${s}`).not.toMatch(/Error|chyba serveru/i);
  });
});
