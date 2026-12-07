/**
 * Sdílený přístup k databázi pro všechny služby (admin, web, revizor, mailer).
 * Veškeré SQL je tady, vždy přes tagged template literals Bun.SQL.
 */
import { SQL } from "bun";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { existsSync } from "node:fs";
import { renderEmail, type MailKind, type MailEvent } from "./mail-templates";
import { localNow, utcToLocal, localToUtc, addDays } from "./time";

/** `cancelled` = zrušená akce: registrovaným odejde e-mail, web ji skryje a registraci zavře. */
export const STATUSES = ["planned", "confirmed", "done", "cancelled"] as const;
export type Status = (typeof STATUSES)[number];

/** Délky sloupců – validace je musí hlídat, jinak MySQL vrátí chybu. */
export const MAX_LEN = { title: 200, place: 200, note: 10000, name: 200, email: 254 } as const;

/** Slug se skládá z `a-z`, `0-9` a pomlček. Základ max. 80 znaků, zbytek je rezerva na „-2“ apod. */
const SLUG_BASE_LEN = 80;

export type EventRow = {
  id: number;
  title: string;
  /** Adresa veřejné stránky: /e/:slug. Vzniká z názvu při založení a dál se nemění. */
  slug: string;
  /** Místní čas bez zóny: `YYYY-MM-DD` (celodenní) nebo `YYYY-MM-DDTHH:MM`. */
  starts_at: string;
  place: string | null;
  capacity: number | null;
  status: Status;
  note: string | null;
  /** Zobrazuje se na veřejném webu a jde se na ni registrovat. */
  is_public: boolean;
  /** Počet registrací (počítá se v SQL). */
  registered: number;
  created_at: string;
};

export type EventInput = Omit<EventRow, "id" | "slug" | "registered" | "created_at">;

export type Registration = {
  id: number;
  event_id: number;
  name: string;
  email: string;
  /** 6místný kód pro kontrolu u vstupu, unikátní v rámci akce. */
  code: string;
  /** Kdy revizor potvrdil příchod (`YYYY-MM-DD HH:MM:SS`, místní čas), null = zatím nedorazil. */
  checked_in_at: string | null;
  /** `YYYY-MM-DD HH:MM:SS`, místní čas (v DB je UTC, převádí se při čtení). */
  created_at: string;
};

/** Kdo se přihlásil: majitel do administrace, revizor do kontroly vstupu, nebo správce fronty e-mailů. */
export type Role = "admin" | "revizor" | "fronta";

/**
 * Připojení k MySQL/MariaDB:
 * 1. Produkce (Docker ve VPS Centru): platforma předá DB_HOST, DB_USER, DB_NAME, DB_SOCKET
 *    (volitelně DB_PASSWORD, DB_PORT). Když soubor DB_SOCKET v kontejneru existuje, jde
 *    se přes unix socket, jinak přes TCP na DB_HOST.
 * 2. Lokálně a v docker compose: DATABASE_URL=mysql://uzivatel:heslo@host:3306/databaze
 */
function connect(): { sql: SQL; describe: string } {
  const env = process.env;
  const fail = (msg: string): never => {
    console.error(
      `${msg}\n` +
        "Nastav DB_USER, DB_NAME a DB_SOCKET nebo DB_HOST (volitelně DB_PASSWORD, DB_PORT),\n" +
        "nebo DATABASE_URL=mysql://uzivatel:heslo@host:3306/databaze.",
    );
    process.exit(1);
  };

  if (env.DB_HOST || env.DB_SOCKET || env.DB_USER || env.DB_NAME) {
    if (!env.DB_USER) fail("Chybí DB_USER.");
    if (!env.DB_NAME) fail("Chybí DB_NAME.");
    const socket = env.DB_SOCKET && existsSync(env.DB_SOCKET) ? env.DB_SOCKET : undefined;
    if (!socket && !env.DB_HOST)
      fail(env.DB_SOCKET ? `Socket ${env.DB_SOCKET} neexistuje a DB_HOST není nastavený.` : "Chybí DB_SOCKET i DB_HOST.");
    // DB_HOST může obsahovat i port („host:3306“).
    const [hostname, hostPort] = (env.DB_HOST ?? "localhost").split(":");
    const port = Number(env.DB_PORT ?? hostPort ?? 3306);
    return {
      sql: new SQL({
        adapter: "mysql",
        ...(socket ? { socket } : { hostname, port }),
        username: env.DB_USER,
        password: env.DB_PASSWORD ?? "",
        database: env.DB_NAME,
      }),
      describe: `${env.DB_USER}@${socket ? `socket ${socket}` : `${hostname}:${port}`}/${env.DB_NAME}`,
    };
  }

  const url = env.DATABASE_URL;
  if (!url) fail("Chybí připojení k databázi.");
  if (!/^(mysql|mariadb):\/\//.test(url!)) fail("DATABASE_URL musí začínat mysql:// nebo mariadb://.");
  const u = new URL(url!);
  return { sql: new SQL(url!), describe: `${decodeURIComponent(u.username)}@${u.host}${u.pathname}` };
}

const { sql, describe } = connect();
/** Kam se aplikace připojuje (bez hesla) – pro log při startu. */
export const dbTarget = describe;

export async function close() {
  await sql.close();
}

// ---------- schéma ----------

async function hasColumn(db: SQL, table: string, column: string) {
  const [{ n }] = await db`
    SELECT COUNT(*) AS n FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${table} AND COLUMN_NAME = ${column}
  `;
  return Number(n) > 0;
}

/** Definice sloupce, např. „enum('a','b')“ – pro rozšíření ENUM. */
async function columnType(db: SQL, table: string, column: string): Promise<string> {
  const [row] = await db`
    SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${table} AND COLUMN_NAME = ${column}
  `;
  return String(row?.t ?? "");
}

async function hasIndex(db: SQL, table: string, index: string) {
  const [{ n }] = await db`
    SELECT COUNT(*) AS n FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${table} AND INDEX_NAME = ${index}
  `;
  return Number(n) > 0;
}

/**
 * Vytvoří a doplní schéma. Je idempotentní a stávající data nechává být.
 * Obě služby ho volají při startu současně, proto běží pod zámkem GET_LOCK
 * na jednom vyhrazeném spojení (zámek patří spojení, ne poolu).
 */
export async function migrate() {
  const db = await sql.reserve();
  try {
    const [{ ok }] = await db`SELECT GET_LOCK(CONCAT('moje_akce_migrate:', DATABASE()), 60) AS ok`;
    if (Number(ok) !== 1) throw new Error("Nepodařilo se získat zámek pro úpravu schématu (běží jiná migrace?).");
    try {
      await migrateLocked(db);
    } finally {
      await db`SELECT RELEASE_LOCK(CONCAT('moje_akce_migrate:', DATABASE()))`;
    }
  } finally {
    db.release();
  }
}

async function migrateLocked(db: SQL) {
  // starts_at je DATETIME; akce jen s datem (bez času) mají has_time = 0 a čas 00:00.
  await db`
    CREATE TABLE IF NOT EXISTS events (
      id         INT UNSIGNED NOT NULL AUTO_INCREMENT,
      title      VARCHAR(200) NOT NULL,
      slug       VARCHAR(100) NOT NULL,
      starts_at  DATETIME     NOT NULL,
      has_time   TINYINT(1)   NOT NULL DEFAULT 1,
      place      VARCHAR(200) NULL,
      capacity   INT UNSIGNED NULL,
      status     ENUM('planned', 'confirmed', 'done', 'cancelled') NOT NULL DEFAULT 'planned',
      note       TEXT         NULL,
      is_public  TINYINT(1)   NOT NULL DEFAULT 0,
      created_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY events_slug (slug),
      KEY events_starts_at (starts_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `;

  // Starší verze tabulky neměly některé sloupce. ADD COLUMN IF NOT EXISTS umí jen MariaDB,
  // proto se ptáme přes information_schema (funguje i v MySQL).
  if (!(await hasColumn(db, "events", "has_time"))) {
    await db`ALTER TABLE events ADD COLUMN has_time TINYINT(1) NOT NULL DEFAULT 1 AFTER starts_at`;
  }
  if (!(await hasColumn(db, "events", "is_public"))) {
    // Stávající akce zůstanou neveřejné, dokud je majitel nezveřejní.
    await db`ALTER TABLE events ADD COLUMN is_public TINYINT(1) NOT NULL DEFAULT 0 AFTER note`;
  }
  if (!(await hasColumn(db, "events", "slug"))) {
    // Nejdřív jako NULL, aby šly dopočítat slugy existujících akcí, pak NOT NULL + UNIQUE.
    await db`ALTER TABLE events ADD COLUMN slug VARCHAR(100) NULL AFTER title`;
  }
  const missing = await db`SELECT id, title FROM events WHERE slug IS NULL OR slug = '' ORDER BY id`;
  for (const r of missing) {
    await db`UPDATE events SET slug = ${await uniqueSlug(db, r.title, Number(r.id))} WHERE id = ${r.id}`;
  }
  const [slugCol] = await db`
    SELECT IS_NULLABLE AS nullable FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'events' AND COLUMN_NAME = 'slug'
  `;
  if (slugCol?.nullable === "YES") {
    await db`ALTER TABLE events MODIFY slug VARCHAR(100) NOT NULL`;
  }
  if (!(await hasIndex(db, "events", "events_slug"))) {
    await db`ALTER TABLE events ADD UNIQUE KEY events_slug (slug)`;
  }
  if (!(await columnType(db, "events", "status")).includes("'cancelled'")) {
    await db`ALTER TABLE events MODIFY status ENUM('planned', 'confirmed', 'done', 'cancelled') NOT NULL DEFAULT 'planned'`;
  }

  // Registrace z veřejného webu. Smazáním akce zmizí i její registrace.
  await db`
    CREATE TABLE IF NOT EXISTS registrations (
      id         INT UNSIGNED NOT NULL AUTO_INCREMENT,
      event_id   INT UNSIGNED NOT NULL,
      name       VARCHAR(200) NOT NULL,
      email      VARCHAR(254) NOT NULL,
      code       CHAR(6)      NOT NULL,
      checked_in_at DATETIME  NULL,
      created_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY registrations_event_email (event_id, email),
      UNIQUE KEY registrations_event_code (event_id, code),
      CONSTRAINT registrations_event FOREIGN KEY (event_id) REFERENCES events (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `;

  // Kód pro vstup a potvrzení příchodu. Stávajícím registracím se kód dopočítá.
  if (!(await hasColumn(db, "registrations", "code"))) {
    await db`ALTER TABLE registrations ADD COLUMN code CHAR(6) NULL AFTER email`;
  }
  if (!(await hasColumn(db, "registrations", "checked_in_at"))) {
    await db`ALTER TABLE registrations ADD COLUMN checked_in_at DATETIME NULL AFTER code`;
  }
  const noCode = await db`SELECT id, event_id FROM registrations WHERE code IS NULL ORDER BY id`;
  if (noCode.length) {
    const taken = new Set<string>(
      (await db`SELECT event_id, code FROM registrations WHERE code IS NOT NULL`).map((r: any) => `${r.event_id}:${r.code}`),
    );
    for (const r of noCode) {
      let code: string;
      do code = newCode();
      while (taken.has(`${r.event_id}:${code}`));
      taken.add(`${r.event_id}:${code}`);
      await db`UPDATE registrations SET code = ${code} WHERE id = ${r.id}`;
    }
  }
  const [codeCol] = await db`
    SELECT IS_NULLABLE AS nullable FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'registrations' AND COLUMN_NAME = 'code'
  `;
  if (codeCol?.nullable === "YES") {
    await db`ALTER TABLE registrations MODIFY code CHAR(6) NOT NULL`;
  }
  if (!(await hasIndex(db, "registrations", "registrations_event_code"))) {
    await db`ALTER TABLE registrations ADD UNIQUE KEY registrations_event_code (event_id, code)`;
  }

  // id = SHA-256 tokenu z cookie. Únik tabulky tak neprozradí platné cookie.
  await db`
    CREATE TABLE IF NOT EXISTS sessions (
      id         CHAR(64) NOT NULL,
      role       ENUM('admin', 'revizor', 'fronta') NOT NULL DEFAULT 'admin',
      expires_at DATETIME NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY sessions_expires_at (expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin
  `;
  if (!(await hasColumn(db, "sessions", "role"))) {
    // Dosavadní sessions patří administraci.
    await db`ALTER TABLE sessions ADD COLUMN role ENUM('admin', 'revizor') NOT NULL DEFAULT 'admin' AFTER id`;
  }
  if (!(await columnType(db, "sessions", "role")).includes("'fronta'")) {
    await db`ALTER TABLE sessions MODIFY role ENUM('admin', 'revizor', 'fronta') NOT NULL DEFAULT 'admin'`;
  }

  // Fronta e-mailů (outbox). Řádek vzniká ve stejné transakci jako registrace / zrušení akce,
  // odesílá ho služba mail (src/mailer.ts). Text je vyrenderovaný už při zařazení, takže
  // přehled fronty ukazuje přesně to, co odešlo. Po smazání akce/registrace historie zůstává.
  await db`
    CREATE TABLE IF NOT EXISTS emails (
      id              INT UNSIGNED NOT NULL AUTO_INCREMENT,
      kind            ENUM('confirm', 'cancel', 'reminder') NOT NULL,
      event_id        INT UNSIGNED NULL,
      registration_id INT UNSIGNED NULL,
      to_email        VARCHAR(254) NOT NULL,
      to_name         VARCHAR(200) NULL,
      subject         VARCHAR(300) NOT NULL,
      body_text       MEDIUMTEXT   NOT NULL,
      body_html       MEDIUMTEXT   NOT NULL,
      status          ENUM('queued', 'sending', 'sent', 'failed', 'cancelled') NOT NULL DEFAULT 'queued',
      attempts        INT UNSIGNED NOT NULL DEFAULT 0,
      next_attempt_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      locked_until    DATETIME     NULL,
      last_error      TEXT         NULL,
      transport       VARCHAR(20)  NULL,
      dedupe_key      VARCHAR(100) NULL,
      created_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      sent_at         DATETIME     NULL,
      PRIMARY KEY (id),
      UNIQUE KEY emails_dedupe (dedupe_key),
      KEY emails_queue (status, next_attempt_at),
      KEY emails_created (created_at),
      CONSTRAINT emails_event FOREIGN KEY (event_id) REFERENCES events (id) ON DELETE SET NULL,
      CONSTRAINT emails_registration FOREIGN KEY (registration_id) REFERENCES registrations (id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `;
}

/** Náhodný kód 000000–999999. */
const newCode = () => String(randomInt(0, 1_000_000)).padStart(6, "0");

// ---------- slug ----------

/** „Webinář: Docker & Bun!“ → „webinar-docker-bun“. */
export function slugify(title: string): string {
  const s = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "") // diakritika
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, SLUG_BASE_LEN)
    .replace(/-+$/, "");
  return s || "akce";
}

/** Slug z názvu, který v tabulce ještě není (jinak přidá „-2“, „-3“…). `exceptId` = vlastní řádek. */
async function uniqueSlug(db: SQL, title: string, exceptId = 0): Promise<string> {
  const base = slugify(title);
  // Slug obsahuje jen [a-z0-9-], takže v LIKE nehrozí zástupné znaky.
  const rows = await db`
    SELECT slug FROM events WHERE (slug = ${base} OR slug LIKE ${`${base}-%`}) AND id <> ${exceptId}
  `;
  const taken = new Set(rows.map((r: any) => r.slug));
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

// ---------- akce ----------

/** `YYYY-MM-DD` / `YYYY-MM-DDTHH:MM[:SS]` → hodnota pro DATETIME + příznak času. */
function toDb(starts_at: string) {
  const [date, time] = starts_at.split("T");
  const t = time ? (time.length === 5 ? `${time}:00` : time) : "00:00:00";
  return { datetime: `${date} ${t}`, has_time: time ? 1 : 0 };
}

/** Řádek z EVENT_COLS → EventRow (celodenní akce vrací jen datum). */
function fromDb(r: any): EventRow {
  return {
    id: Number(r.id),
    title: r.title,
    slug: r.slug,
    starts_at: Number(r.has_time) ? r.starts_at : r.starts_at.slice(0, 10),
    place: r.place,
    capacity: r.capacity === null ? null : Number(r.capacity),
    status: r.status,
    note: r.note,
    is_public: Number(r.is_public) === 1,
    registered: Number(r.registered),
    created_at: utcToLocal(r.created_at),
  };
}

/**
 * Sloupce pro čtení akcí. Datum formátujeme už v SQL – ovladač by DATETIME převedl
 * na Date v UTC a místní čas by se posunul o časové pásmo.
 */
const EVENT_COLS = sql`
  events.id, events.title, events.slug, DATE_FORMAT(events.starts_at, '%Y-%m-%dT%H:%i') AS starts_at,
  events.has_time, events.place, events.capacity, events.status, events.note, events.is_public,
  (SELECT COUNT(*) FROM registrations r WHERE r.event_id = events.id) AS registered,
  DATE_FORMAT(events.created_at, '%Y-%m-%d %H:%i:%s') AS created_at
`;

/**
 * Akce ještě nezačala. Celodenní akce platí do konce svého dne. `starts_at` je místní čas,
 * proto se porovnává s místním „teď“ z aplikace, ne s NOW() (spojení běží v UTC, viz time.ts).
 * Stejné pravidlo používá admin v prohlížeči (nowKey/sortKey v app.js).
 */
function isUpcoming() {
  const now = localNow();
  return sql`
    ((events.has_time = 1 AND events.starts_at >= ${now.datetime}) OR (events.has_time = 0 AND events.starts_at >= ${now.date}))
  `;
}

export async function listEvents(status?: Status): Promise<EventRow[]> {
  const rows = status
    ? await sql`SELECT ${EVENT_COLS} FROM events WHERE status = ${status} ORDER BY events.starts_at, id`
    : await sql`SELECT ${EVENT_COLS} FROM events ORDER BY events.starts_at, id`;
  return rows.map(fromDb);
}

export async function getEvent(id: number): Promise<EventRow | null> {
  const [row] = await sql`SELECT ${EVENT_COLS} FROM events WHERE id = ${id}`;
  return row ? fromDb(row) : null;
}

export async function createEvent(e: EventInput): Promise<EventRow> {
  const { datetime, has_time } = toDb(e.starts_at);
  // LAST_INSERT_ID() platí jen pro stejné spojení – transakce ho drží po celou dobu.
  const id = await sql.begin(async (tx) => {
    const slug = await uniqueSlug(tx, e.title);
    await tx`
      INSERT INTO events (title, slug, starts_at, has_time, place, capacity, status, note, is_public)
      VALUES (${e.title}, ${slug}, ${datetime}, ${has_time}, ${e.place}, ${e.capacity}, ${e.status},
              ${e.note}, ${e.is_public ? 1 : 0})
    `;
    const [{ id }] = await tx`SELECT LAST_INSERT_ID() AS id`;
    return Number(id);
  });
  return (await getEvent(id))!;
}

/**
 * Přepíše všechny sloupce kromě slugu (odkazy na veřejnou stránku tak přežijí přejmenování).
 * Přechod do stavu `cancelled` ve stejné transakci zařadí e-maily o zrušení všem registrovaným
 * a zruší jejich čekající potvrzení a připomínky.
 */
export async function updateEvent(id: number, e: EventInput): Promise<EventRow | null> {
  const { datetime, has_time } = toDb(e.starts_at);
  const found = await sql.begin(async (tx) => {
    const [old] = await tx`SELECT status FROM events WHERE id = ${id} FOR UPDATE`;
    if (!old) return false;
    await tx`
    UPDATE events SET
      title     = ${e.title},
      starts_at = ${datetime},
      has_time  = ${has_time},
      place     = ${e.place},
      capacity  = ${e.capacity},
      status    = ${e.status},
      note      = ${e.note},
      is_public = ${e.is_public ? 1 : 0}
    WHERE id = ${id}
  `;
    if (old.status !== "cancelled" && e.status === "cancelled") await enqueueCancellation(tx, id);
    return true;
  });
  return found ? await getEvent(id) : null;
}

/** Smaže akci i registrace. Čekající potvrzení a připomínky se zruší, e-maily o zrušení odejdou. */
export async function deleteEvent(id: number): Promise<boolean> {
  return await sql.begin(async (tx) => {
    await tx`
      UPDATE emails SET status = 'cancelled', last_error = 'Akce byla smazána.', dedupe_key = NULL
      WHERE event_id = ${id} AND status = 'queued' AND kind IN ('confirm', 'reminder')
    `;
    const res = await tx`DELETE FROM events WHERE id = ${id}`;
    return res.affectedRows > 0;
  });
}

/**
 * Import jedné akce (scripts/import-sqlite.ts). Akci se stejným názvem a začátkem
 * přeskočí, takže skript jde pustit opakovaně bez duplicit. Vrací true, když vložil.
 */
export async function importEvent(e: EventInput, created_at: string | null): Promise<boolean> {
  const { datetime, has_time } = toDb(e.starts_at);
  return await sql.begin(async (tx) => {
    const [{ n }] = await tx`
      SELECT COUNT(*) AS n FROM events
      WHERE title = ${e.title} AND starts_at = ${datetime} AND has_time = ${has_time}
      FOR UPDATE
    `;
    if (Number(n) > 0) return false;
    const slug = await uniqueSlug(tx, e.title);
    await tx`
      INSERT INTO events (title, slug, starts_at, has_time, place, capacity, status, note, is_public, created_at)
      VALUES (${e.title}, ${slug}, ${datetime}, ${has_time}, ${e.place}, ${e.capacity}, ${e.status}, ${e.note},
              ${e.is_public ? 1 : 0}, COALESCE(${created_at}, CURRENT_TIMESTAMP))
    `;
    return true;
  });
}

// ---------- veřejný web ----------

/** Nadcházející veřejné akce, od nejbližší. */
export async function listPublicEvents(): Promise<EventRow[]> {
  const rows = await sql`
    SELECT ${EVENT_COLS} FROM events
    WHERE events.is_public = 1 AND events.status <> 'cancelled' AND ${isUpcoming()}
    ORDER BY events.starts_at, events.id
  `;
  return rows.map(fromDb);
}

/** Veřejná akce podle slugu (i proběhlá nebo zrušená – stránka pak jen nepustí k registraci). */
export async function getPublicEvent(slug: string): Promise<(EventRow & { upcoming: boolean }) | null> {
  const [row] = await sql`
    SELECT ${EVENT_COLS}, ${isUpcoming()} AS upcoming FROM events
    WHERE events.slug = ${slug} AND events.is_public = 1
  `;
  return row ? { ...fromDb(row), upcoming: Number(row.upcoming) === 1 } : null;
}

export type RegisterResult =
  | { result: "ok"; code: string }
  | { result: "not_found" | "closed" | "cancelled" | "full" | "duplicate"; code?: undefined };

/**
 * Registrace na veřejnou akci. Řádek akce se zamkne (FOR UPDATE), takže souběžné
 * registrace na stejnou akci jdou po sobě a kapacita se nepřekročí.
 * Potvrzovací e-mail se zařadí do fronty ve stejné transakci (buď obojí, nebo nic).
 */
export async function register(slug: string, name: string, email: string): Promise<RegisterResult> {
  try {
    return await sql.begin(async (tx) => {
      const [ev] = await tx`
        SELECT ${MAIL_EVENT_COLS}, events.capacity, events.status, ${isUpcoming()} AS upcoming FROM events
        WHERE events.slug = ${slug} AND events.is_public = 1
        FOR UPDATE
      `;
      if (!ev) return { result: "not_found" };
      if (ev.status === "cancelled") return { result: "cancelled" };
      if (Number(ev.upcoming) !== 1) return { result: "closed" };

      // Kdo už registrovaný je, dozví se to i u plné akce.
      const [{ dup }] = await tx`
        SELECT COUNT(*) AS dup FROM registrations WHERE event_id = ${ev.id} AND email = ${email}
      `;
      if (Number(dup) > 0) return { result: "duplicate" };

      if (ev.capacity !== null) {
        const [{ n }] = await tx`SELECT COUNT(*) AS n FROM registrations WHERE event_id = ${ev.id}`;
        if (Number(n) >= Number(ev.capacity)) return { result: "full" };
      }

      // Řádek akce je zamčený, takže kód mezi kontrolou a INSERT nikdo jiný nezabere.
      let code: string;
      for (;;) {
        code = newCode();
        const [{ n }] = await tx`SELECT COUNT(*) AS n FROM registrations WHERE event_id = ${ev.id} AND code = ${code}`;
        if (Number(n) === 0) break;
      }
      await tx`INSERT INTO registrations (event_id, name, email, code) VALUES (${ev.id}, ${name}, ${email}, ${code})`;
      const [{ regId }] = await tx`SELECT LAST_INSERT_ID() AS regId`;
      await enqueueEmail(tx, "confirm", toMailEvent(ev), { id: Number(regId), name, email, code });
      return { result: "ok", code };
    });
  } catch (e: any) {
    // Pojistka pro UNIQUE(event_id, email) – zámek akce by tomu měl zabránit dřív.
    if (e?.errno === 1062 || e?.code === "ER_DUP_ENTRY") return { result: "duplicate" };
    throw e;
  }
}

// ---------- registrace (admin) ----------

const REG_COLS = sql`
  registrations.id, registrations.event_id, registrations.name, registrations.email, registrations.code,
  DATE_FORMAT(registrations.checked_in_at, '%Y-%m-%d %H:%i:%s') AS checked_in_at,
  DATE_FORMAT(registrations.created_at, '%Y-%m-%d %H:%i:%s') AS created_at
`;

const toRegistration = (r: any): Registration => ({
  id: Number(r.id),
  event_id: Number(r.event_id),
  name: r.name,
  email: r.email,
  code: r.code,
  checked_in_at: utcToLocal(r.checked_in_at),
  created_at: utcToLocal(r.created_at),
});

export async function listRegistrations(eventId: number): Promise<Registration[]> {
  const rows = await sql`
    SELECT ${REG_COLS} FROM registrations WHERE event_id = ${eventId} ORDER BY created_at, id
  `;
  return rows.map(toRegistration);
}

/** Smaže registraci a zruší její ještě neodeslané potvrzení a připomínku. */
export async function deleteRegistration(id: number): Promise<boolean> {
  return await sql.begin(async (tx) => {
    await tx`
      UPDATE emails SET status = 'cancelled', last_error = 'Registrace byla smazána.', dedupe_key = NULL
      WHERE registration_id = ${id} AND status = 'queued' AND kind IN ('confirm', 'reminder')
    `;
    const res = await tx`DELETE FROM registrations WHERE id = ${id}`;
    return res.affectedRows > 0;
  });
}

// ---------- kontrola vstupu (revizor) ----------

export type CheckinEvent = {
  id: number;
  title: string;
  starts_at: string;
  place: string | null;
  registered: number;
  checked_in: number;
  cancelled: boolean;
};

const CHECKIN_EVENT_COLS = sql`
  events.id, events.title, DATE_FORMAT(events.starts_at, '%Y-%m-%dT%H:%i') AS starts_at, events.has_time, events.place,
  events.status,
  (SELECT COUNT(*) FROM registrations r WHERE r.event_id = events.id) AS registered,
  (SELECT COUNT(*) FROM registrations r WHERE r.event_id = events.id AND r.checked_in_at IS NOT NULL) AS checked_in
`;

const toCheckinEvent = (r: any): CheckinEvent => ({
  id: Number(r.id),
  title: r.title,
  starts_at: Number(r.has_time) ? r.starts_at : r.starts_at.slice(0, 10),
  place: r.place,
  registered: Number(r.registered),
  checked_in: Number(r.checked_in),
  cancelled: r.status === "cancelled",
});

/** Akce s registracemi od včerejška dál (místní datum), od nejbližší. */
export async function listCheckinEvents(): Promise<CheckinEvent[]> {
  const rows = await sql`
    SELECT ${CHECKIN_EVENT_COLS} FROM events
    WHERE events.starts_at >= ${addDays(localNow().date, -1)}
      AND EXISTS (SELECT 1 FROM registrations r WHERE r.event_id = events.id)
    ORDER BY events.starts_at, events.id
    LIMIT 50
  `;
  return rows.map(toCheckinEvent);
}

export async function getCheckinEvent(id: number): Promise<CheckinEvent | null> {
  const [row] = await sql`SELECT ${CHECKIN_EVENT_COLS} FROM events WHERE events.id = ${id}`;
  return row ? toCheckinEvent(row) : null;
}

export async function findRegistrationByCode(eventId: number, code: string): Promise<Registration | null> {
  const [row] = await sql`SELECT ${REG_COLS} FROM registrations WHERE event_id = ${eventId} AND code = ${code}`;
  return row ? toRegistration(row) : null;
}

export async function getRegistration(eventId: number, id: number): Promise<Registration | null> {
  const [row] = await sql`SELECT ${REG_COLS} FROM registrations WHERE event_id = ${eventId} AND id = ${id}`;
  return row ? toRegistration(row) : null;
}

/** Jiné akce, ke kterým kód patří (aby revizor poznal, že člověk přišel na špatnou akci). */
export async function eventsWithCode(code: string, exceptEventId: number): Promise<CheckinEvent[]> {
  const rows = await sql`
    SELECT ${CHECKIN_EVENT_COLS} FROM events
    WHERE events.id <> ${exceptEventId}
      AND EXISTS (SELECT 1 FROM registrations r WHERE r.event_id = events.id AND r.code = ${code})
    ORDER BY events.starts_at DESC
    LIMIT 5
  `;
  return rows.map(toCheckinEvent);
}

export type CheckInResult = { result: "ok" | "already"; registration: Registration } | { result: "not_found" };

/** Označí příchod. Druhé potvrzení stejného kódu čas nepřepíše, vrátí „already“. */
export async function checkIn(eventId: number, code: string): Promise<CheckInResult> {
  const res = await sql`
    UPDATE registrations SET checked_in_at = NOW()
    WHERE event_id = ${eventId} AND code = ${code} AND checked_in_at IS NULL
  `;
  const registration = await findRegistrationByCode(eventId, code);
  if (!registration) return { result: "not_found" };
  return { result: res.affectedRows > 0 ? "ok" : "already", registration };
}

/** Zruší potvrzený příchod (překlep revizora). */
export async function undoCheckIn(eventId: number, id: number): Promise<boolean> {
  const res = await sql`
    UPDATE registrations SET checked_in_at = NULL WHERE event_id = ${eventId} AND id = ${id} AND checked_in_at IS NOT NULL
  `;
  return res.affectedRows > 0;
}

// ---------- přihlášení ----------

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** Založí session a vrátí náhodný token pro cookie. */
export async function createSession(days: number, role: Role = "admin"): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await sql`
    INSERT INTO sessions (id, role, expires_at)
    VALUES (${hashToken(token)}, ${role}, DATE_ADD(NOW(), INTERVAL ${days} DAY))
  `;
  return token;
}

/** Platná session dané role – revizorova session do administrace nepustí a naopak. */
export async function isValidSession(token: string | null | undefined, role: Role = "admin"): Promise<boolean> {
  if (!token) return false;
  const [{ n }] = await sql`
    SELECT COUNT(*) AS n FROM sessions WHERE id = ${hashToken(token)} AND role = ${role} AND expires_at > NOW()
  `;
  return Number(n) > 0;
}

export async function deleteSession(token: string) {
  await sql`DELETE FROM sessions WHERE id = ${hashToken(token)}`;
}

export async function deleteExpiredSessions(): Promise<number> {
  const res = await sql`DELETE FROM sessions WHERE expires_at <= NOW()`;
  return res.affectedRows;
}

// ---------- fronta e-mailů ----------

export const EMAIL_STATUSES = ["queued", "sending", "sent", "failed", "cancelled"] as const;
export type EmailStatus = (typeof EMAIL_STATUSES)[number];

/** Po tolika neúspěšných pokusech zůstane e-mail ve stavu `failed` (jde poslat znovu ručně). */
const MAX_ATTEMPTS = 5;
/** Pauza před dalším pokusem (minuty) podle počtu dosavadních pokusů. */
const BACKOFF_MINUTES = [1, 5, 30, 120];

export type EmailRow = {
  id: number;
  kind: MailKind;
  event_id: number | null;
  /** Název akce (null, když už byla smazána). */
  event_title: string | null;
  /** Jde e-mail znovu zařadit do fronty? (viz RETRYABLE) */
  retryable: boolean;
  registration_id: number | null;
  to_email: string;
  to_name: string | null;
  subject: string;
  status: EmailStatus;
  attempts: number;
  /** `YYYY-MM-DD HH:MM:SS`, místní čas (v DB je UTC, převádí se při čtení). */
  next_attempt_at: string;
  last_error: string | null;
  /** Jak odešel: `smtp`, `redirect` (SMTP na MAIL_REDIRECT_TO) nebo `log` (nasucho, nic neodešlo). */
  transport: string | null;
  created_at: string;
  sent_at: string | null;
};

export type EmailFull = EmailRow & { body_text: string; body_html: string };

/**
 * Znovu poslat jde chybný e-mail, nebo zrušený, pokud ještě dává smysl: e-mail o zrušení vždy,
 * potvrzení a připomínka jen dokud registrace existuje a akce není zrušená.
 * Výraz potřebuje `LEFT JOIN events ON events.id = emails.event_id`.
 */
const RETRYABLE = sql`
  (emails.status = 'failed' OR (emails.status = 'cancelled' AND (emails.kind = 'cancel'
    OR (emails.registration_id IS NOT NULL AND COALESCE(events.status, 'cancelled') <> 'cancelled'))))
`;

const EMAIL_COLS = sql`
  emails.id, emails.kind, emails.event_id, events.title AS event_title, ${RETRYABLE} AS retryable, emails.registration_id,
  emails.to_email, emails.to_name, emails.subject, emails.status, emails.attempts,
  DATE_FORMAT(emails.next_attempt_at, '%Y-%m-%d %H:%i:%s') AS next_attempt_at,
  emails.last_error, emails.transport,
  DATE_FORMAT(emails.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
  DATE_FORMAT(emails.sent_at, '%Y-%m-%d %H:%i:%s') AS sent_at
`;

const toEmailRow = (r: any): EmailRow => ({
  id: Number(r.id),
  kind: r.kind,
  event_id: r.event_id === null ? null : Number(r.event_id),
  event_title: r.event_title ?? null,
  retryable: Number(r.retryable) === 1,
  registration_id: r.registration_id === null ? null : Number(r.registration_id),
  to_email: r.to_email,
  to_name: r.to_name,
  subject: r.subject,
  status: r.status,
  attempts: Number(r.attempts),
  next_attempt_at: utcToLocal(r.next_attempt_at),
  last_error: r.last_error,
  transport: r.transport,
  created_at: utcToLocal(r.created_at),
  sent_at: utcToLocal(r.sent_at),
});

/** Sloupce akce potřebné pro text e-mailu. */
const MAIL_EVENT_COLS = sql`
  events.id, events.title, events.slug, DATE_FORMAT(events.starts_at, '%Y-%m-%dT%H:%i') AS starts_at,
  events.has_time, events.place
`;

type MailEventRow = MailEvent & { id: number };
type MailRecipient = { id: number; name: string; email: string; code: string };

const toMailEvent = (r: any): MailEventRow => ({
  id: Number(r.id),
  title: r.title,
  slug: r.slug,
  starts_at: Number(r.has_time) ? r.starts_at : r.starts_at.slice(0, 10),
  place: r.place,
});

/**
 * Zařadí e-mail do fronty v rámci transakce volajícího. `dedupe_key` (druh + registrace)
 * zajistí, že stejný e-mail stejné registraci nevznikne dvakrát (např. připomínka po restartu).
 */
async function enqueueEmail(tx: SQL, kind: MailKind, ev: MailEventRow, reg: MailRecipient) {
  const m = renderEmail(kind, ev, reg);
  await tx`
    INSERT INTO emails (kind, event_id, registration_id, to_email, to_name, subject, body_text, body_html, dedupe_key)
    VALUES (${kind}, ${ev.id}, ${reg.id}, ${reg.email}, ${reg.name}, ${m.subject}, ${m.text}, ${m.html}, ${`${kind}:${reg.id}`})
    ON DUPLICATE KEY UPDATE id = id
  `;
}

/** E-maily o zrušení akce všem registrovaným; čekající potvrzení a připomínky se zruší. */
async function enqueueCancellation(tx: SQL, eventId: number) {
  // dedupe_key = NULL: kdyby se akce zase obnovila, připomínka může vzniknout znovu.
  await tx`
    UPDATE emails SET status = 'cancelled', last_error = 'Akce byla zrušena.', dedupe_key = NULL
    WHERE event_id = ${eventId} AND status = 'queued' AND kind IN ('confirm', 'reminder')
  `;
  const [ev] = await tx`SELECT ${MAIL_EVENT_COLS} FROM events WHERE events.id = ${eventId}`;
  const regs = await tx`SELECT id, name, email, code FROM registrations WHERE event_id = ${eventId} ORDER BY id`;
  for (const r of regs) {
    await enqueueEmail(tx, "cancel", toMailEvent(ev), { id: Number(r.id), name: r.name, email: r.email, code: r.code });
  }
}

/**
 * Připomínky na akce, které začínají `tomorrow` (`YYYY-MM-DD`, místní datum akcí – počítá ho
 * volající, protože DB server může běžet v UTC). Kdo se registroval až `today` nebo později,
 * připomínku nedostane – potvrzení má čerstvé. Vrací počet nově zařazených e-mailů.
 */
export async function enqueueReminders(today: string, tomorrow: string, dayAfter: string): Promise<number> {
  const rows = await sql`
    SELECT ${MAIL_EVENT_COLS}, r.id AS reg_id, r.name, r.email, r.code
    FROM registrations r JOIN events ON events.id = r.event_id
    WHERE events.status <> 'cancelled'
      AND events.starts_at >= ${tomorrow}
      AND events.starts_at <  ${dayAfter}
      AND r.created_at < ${localToUtc(today)}
      AND NOT EXISTS (SELECT 1 FROM emails m WHERE m.dedupe_key = CONCAT('reminder:', r.id))
    ORDER BY r.id
  `;
  if (!rows.length) return 0;
  await sql.begin(async (tx) => {
    for (const r of rows) {
      await enqueueEmail(tx, "reminder", toMailEvent(r), { id: Number(r.reg_id), name: r.name, email: r.email, code: r.code });
    }
  });
  return rows.length;
}

/**
 * Vezme další e-mail k odeslání a označí ho `sending` s „pronájmem“ na `leaseMinutes`.
 * SKIP LOCKED: víc workerů si nikdy nevezme stejný řádek.
 */
export async function claimNextEmail(leaseMinutes = 5): Promise<EmailFull | null> {
  return await sql.begin(async (tx) => {
    const [row] = await tx`
      SELECT id FROM emails
      WHERE status = 'queued' AND next_attempt_at <= NOW()
      ORDER BY next_attempt_at, id
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    `;
    if (!row) return null;
    await tx`
      UPDATE emails SET status = 'sending', attempts = attempts + 1, locked_until = NOW() + INTERVAL ${leaseMinutes} MINUTE
      WHERE id = ${row.id}
    `;
    const [full] = await tx`
      SELECT ${EMAIL_COLS}, emails.body_text, emails.body_html
      FROM emails LEFT JOIN events ON events.id = emails.event_id
      WHERE emails.id = ${row.id}
    `;
    return { ...toEmailRow(full), body_text: full.body_text, body_html: full.body_html };
  });
}

export async function markEmailSent(id: number, transport: string) {
  await sql`
    UPDATE emails SET status = 'sent', sent_at = NOW(), transport = ${transport}, locked_until = NULL, last_error = NULL
    WHERE id = ${id}
  `;
}

/** Neúspěch: dočasná chyba → zpět do fronty s pauzou, trvalá nebo poslední pokus → `failed`. */
export async function markEmailFailed(id: number, error: string, permanent: boolean) {
  const [row] = await sql`SELECT attempts FROM emails WHERE id = ${id}`;
  if (!row) return;
  const attempts = Number(row.attempts);
  const msg = error.slice(0, 2000);
  if (permanent || attempts >= MAX_ATTEMPTS) {
    await sql`UPDATE emails SET status = 'failed', locked_until = NULL, last_error = ${msg} WHERE id = ${id}`;
  } else {
    const delay = BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)];
    await sql`
      UPDATE emails SET status = 'queued', locked_until = NULL, last_error = ${msg},
        next_attempt_at = NOW() + INTERVAL ${delay} MINUTE
      WHERE id = ${id}
    `;
  }
}

/** E-maily, jejichž odesílání se přerušilo (pád/restart workeru), vrátí do fronty. */
export async function requeueStaleEmails(): Promise<number> {
  const res = await sql`
    UPDATE emails SET status = 'queued', locked_until = NULL,
      last_error = 'Odesílání se přerušilo (restart služby?), zkusí se znovu.'
    WHERE status = 'sending' AND locked_until < NOW()
  `;
  return res.affectedRows;
}

/** Smaže vyřízené e-maily starší než `days` dní. Čekající nikdy. */
export async function purgeOldEmails(days: number): Promise<number> {
  const res = await sql`
    DELETE FROM emails WHERE status IN ('sent', 'failed', 'cancelled') AND created_at < NOW() - INTERVAL ${days} DAY
  `;
  return res.affectedRows;
}

// --- přehled fronty (src/mailer.ts) ---

export async function emailCounts(): Promise<Record<EmailStatus, number>> {
  const counts = Object.fromEntries(EMAIL_STATUSES.map((s) => [s, 0])) as Record<EmailStatus, number>;
  for (const r of await sql`SELECT status, COUNT(*) AS n FROM emails GROUP BY status`) counts[r.status as EmailStatus] = Number(r.n);
  return counts;
}

/** Nejnovější e-maily (volitelně jen v daném stavu). Čekající jsou seřazené podle pořadí odeslání. */
export async function listEmails(status: EmailStatus | null, limit = 200): Promise<EmailRow[]> {
  const rows = !status
    ? await sql`SELECT ${EMAIL_COLS} FROM emails LEFT JOIN events ON events.id = emails.event_id ORDER BY emails.id DESC LIMIT ${limit}`
    : status === "queued"
      ? await sql`
          SELECT ${EMAIL_COLS} FROM emails LEFT JOIN events ON events.id = emails.event_id
          WHERE emails.status = 'queued' ORDER BY emails.next_attempt_at, emails.id LIMIT ${limit}`
      : await sql`
          SELECT ${EMAIL_COLS} FROM emails LEFT JOIN events ON events.id = emails.event_id
          WHERE emails.status = ${status} ORDER BY emails.id DESC LIMIT ${limit}`;
  return rows.map(toEmailRow);
}

export async function getEmail(id: number): Promise<EmailFull | null> {
  const [row] = await sql`
    SELECT ${EMAIL_COLS}, emails.body_text, emails.body_html
    FROM emails LEFT JOIN events ON events.id = emails.event_id
    WHERE emails.id = ${id}
  `;
  return row ? { ...toEmailRow(row), body_text: row.body_text, body_html: row.body_html } : null;
}

/** Neodeslaný (`failed`) nebo zrušený e-mail vrátí do fronty s novými pokusy (jen když je RETRYABLE). */
export async function retryEmail(id: number): Promise<boolean> {
  const res = await sql`
    UPDATE emails LEFT JOIN events ON events.id = emails.event_id
    SET emails.status = 'queued', emails.attempts = 0, emails.next_attempt_at = NOW(), emails.last_error = NULL
    WHERE emails.id = ${id} AND ${RETRYABLE}
  `;
  return res.affectedRows > 0;
}

/** Zruší e-mail, který ještě čeká ve frontě. */
export async function cancelEmail(id: number): Promise<boolean> {
  const res = await sql`
    UPDATE emails SET status = 'cancelled', last_error = 'Zrušeno ručně v přehledu fronty.'
    WHERE id = ${id} AND status = 'queued'
  `;
  return res.affectedRows > 0;
}
