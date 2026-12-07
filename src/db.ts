/**
 * Sdílený přístup k databázi pro obě služby (src/admin.ts i src/web.ts).
 * Veškeré SQL je tady, vždy přes tagged template literals Bun.SQL.
 */
import { SQL } from "bun";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { existsSync } from "node:fs";

export const STATUSES = ["planned", "confirmed", "done"] as const;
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
  /** Kdy revizor potvrdil příchod (`YYYY-MM-DD HH:MM:SS`), null = zatím nedorazil. */
  checked_in_at: string | null;
  /** `YYYY-MM-DD HH:MM:SS`, čas databázového serveru. */
  created_at: string;
};

/** Kdo se přihlásil: majitel do administrace, nebo revizor do kontroly vstupu (/revizor). */
export type Role = "admin" | "revizor";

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
      status     ENUM('planned', 'confirmed', 'done') NOT NULL DEFAULT 'planned',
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
      role       ENUM('admin', 'revizor') NOT NULL DEFAULT 'admin',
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
    created_at: r.created_at,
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
 * Akce ještě nezačala (podle hodin DB serveru). Celodenní akce platí do konce svého dne.
 * Stejné pravidlo používá admin v prohlížeči (nowKey/sortKey v app.js).
 */
const IS_UPCOMING = sql`
  ((events.has_time = 1 AND events.starts_at >= NOW()) OR (events.has_time = 0 AND events.starts_at >= CURDATE()))
`;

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

/** Přepíše všechny sloupce kromě slugu (odkazy na veřejnou stránku tak přežijí přejmenování). */
export async function updateEvent(id: number, e: EventInput): Promise<EventRow | null> {
  const { datetime, has_time } = toDb(e.starts_at);
  await sql`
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
  return await getEvent(id);
}

export async function deleteEvent(id: number): Promise<boolean> {
  const res = await sql`DELETE FROM events WHERE id = ${id}`;
  return res.affectedRows > 0;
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
    WHERE events.is_public = 1 AND ${IS_UPCOMING}
    ORDER BY events.starts_at, events.id
  `;
  return rows.map(fromDb);
}

/** Veřejná akce podle slugu (i proběhlá – stránka pak jen nepustí k registraci). */
export async function getPublicEvent(slug: string): Promise<(EventRow & { upcoming: boolean }) | null> {
  const [row] = await sql`
    SELECT ${EVENT_COLS}, ${IS_UPCOMING} AS upcoming FROM events
    WHERE events.slug = ${slug} AND events.is_public = 1
  `;
  return row ? { ...fromDb(row), upcoming: Number(row.upcoming) === 1 } : null;
}

export type RegisterResult =
  | { result: "ok"; code: string }
  | { result: "not_found" | "closed" | "full" | "duplicate"; code?: undefined };

/**
 * Registrace na veřejnou akci. Řádek akce se zamkne (FOR UPDATE), takže souběžné
 * registrace na stejnou akci jdou po sobě a kapacita se nepřekročí.
 */
export async function register(slug: string, name: string, email: string): Promise<RegisterResult> {
  try {
    return await sql.begin(async (tx) => {
      const [ev] = await tx`
        SELECT events.id, events.capacity, ${IS_UPCOMING} AS upcoming FROM events
        WHERE events.slug = ${slug} AND events.is_public = 1
        FOR UPDATE
      `;
      if (!ev) return { result: "not_found" };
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
  checked_in_at: r.checked_in_at ?? null,
  created_at: r.created_at,
});

export async function listRegistrations(eventId: number): Promise<Registration[]> {
  const rows = await sql`
    SELECT ${REG_COLS} FROM registrations WHERE event_id = ${eventId} ORDER BY created_at, id
  `;
  return rows.map(toRegistration);
}

export async function deleteRegistration(id: number): Promise<boolean> {
  const res = await sql`DELETE FROM registrations WHERE id = ${id}`;
  return res.affectedRows > 0;
}

// ---------- kontrola vstupu (revizor) ----------

export type CheckinEvent = {
  id: number;
  title: string;
  starts_at: string;
  place: string | null;
  registered: number;
  checked_in: number;
};

const CHECKIN_EVENT_COLS = sql`
  events.id, events.title, DATE_FORMAT(events.starts_at, '%Y-%m-%dT%H:%i') AS starts_at, events.has_time, events.place,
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
});

/** Akce s registracemi od včerejška dál (podle hodin DB serveru), od nejbližší. */
export async function listCheckinEvents(): Promise<CheckinEvent[]> {
  const rows = await sql`
    SELECT ${CHECKIN_EVENT_COLS} FROM events
    WHERE events.starts_at >= CURDATE() - INTERVAL 1 DAY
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
