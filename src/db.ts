import { SQL } from "bun";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";

export const STATUSES = ["planned", "confirmed", "done"] as const;
export type Status = (typeof STATUSES)[number];

/** Délky sloupců – validace v server.ts je musí hlídat, jinak MySQL vrátí chybu. */
export const MAX_LEN = { title: 200, place: 200, note: 10000 } as const;

export type EventRow = {
  id: number;
  title: string;
  /** Místní čas bez zóny: `YYYY-MM-DD` (celodenní) nebo `YYYY-MM-DDTHH:MM`. */
  starts_at: string;
  place: string | null;
  capacity: number | null;
  status: Status;
  note: string | null;
  created_at: string;
};

export type EventInput = Omit<EventRow, "id" | "created_at">;

/**
 * Připojení k MySQL/MariaDB:
 * 1. Produkce (Docker ve VPS Centru): platforma předá DB_HOST, DB_USER, DB_NAME, DB_SOCKET
 *    (volitelně DB_PASSWORD, DB_PORT). Když soubor DB_SOCKET v kontejneru existuje, jde
 *    se přes unix socket, jinak přes TCP na DB_HOST.
 * 2. Lokálně: DATABASE_URL=mysql://uzivatel:heslo@host:3306/databaze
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

export async function migrate() {
  // starts_at je DATETIME; akce jen s datem (bez času) mají has_time = 0 a čas 00:00.
  await sql`
    CREATE TABLE IF NOT EXISTS events (
      id         INT UNSIGNED NOT NULL AUTO_INCREMENT,
      title      VARCHAR(200) NOT NULL,
      starts_at  DATETIME     NOT NULL,
      has_time   TINYINT(1)   NOT NULL DEFAULT 1,
      place      VARCHAR(200) NULL,
      capacity   INT UNSIGNED NULL,
      status     ENUM('planned', 'confirmed', 'done') NOT NULL DEFAULT 'planned',
      note       TEXT         NULL,
      created_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY events_starts_at (starts_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `;

  // Starší verze tabulky neměla has_time. ADD COLUMN IF NOT EXISTS umí jen MariaDB,
  // proto se ptáme přes information_schema (funguje i v MySQL).
  const [{ n }] = await sql`
    SELECT COUNT(*) AS n FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'events' AND COLUMN_NAME = 'has_time'
  `;
  if (Number(n) === 0) {
    await sql`ALTER TABLE events ADD COLUMN has_time TINYINT(1) NOT NULL DEFAULT 1 AFTER starts_at`;
  }

  // id = SHA-256 tokenu z cookie. Únik tabulky tak neprozradí platné cookie.
  await sql`
    CREATE TABLE IF NOT EXISTS sessions (
      id         CHAR(64) NOT NULL,
      expires_at DATETIME NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY sessions_expires_at (expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin
  `;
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
    starts_at: Number(r.has_time) ? r.starts_at : r.starts_at.slice(0, 10),
    place: r.place,
    capacity: r.capacity === null ? null : Number(r.capacity),
    status: r.status,
    note: r.note,
    created_at: r.created_at,
  };
}

/**
 * Sloupce pro čtení akcí. Datum formátujeme už v SQL – ovladač by DATETIME převedl
 * na Date v UTC a místní čas by se posunul o časové pásmo.
 */
const EVENT_COLS = sql`
  id, title, DATE_FORMAT(starts_at, '%Y-%m-%dT%H:%i') AS starts_at, has_time, place, capacity,
  status, note, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS created_at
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
    await tx`
      INSERT INTO events (title, starts_at, has_time, place, capacity, status, note)
      VALUES (${e.title}, ${datetime}, ${has_time}, ${e.place}, ${e.capacity}, ${e.status}, ${e.note})
    `;
    const [{ id }] = await tx`SELECT LAST_INSERT_ID() AS id`;
    return Number(id);
  });
  return (await getEvent(id))!;
}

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
      note      = ${e.note}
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
    await tx`
      INSERT INTO events (title, starts_at, has_time, place, capacity, status, note, created_at)
      VALUES (${e.title}, ${datetime}, ${has_time}, ${e.place}, ${e.capacity}, ${e.status}, ${e.note},
              COALESCE(${created_at}, CURRENT_TIMESTAMP))
    `;
    return true;
  });
}

// ---------- přihlášení ----------

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** Založí session a vrátí náhodný token pro cookie. */
export async function createSession(days: number): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await sql`
    INSERT INTO sessions (id, expires_at)
    VALUES (${hashToken(token)}, DATE_ADD(NOW(), INTERVAL ${days} DAY))
  `;
  return token;
}

export async function isValidSession(token: string | null | undefined): Promise<boolean> {
  if (!token) return false;
  const [{ n }] = await sql`
    SELECT COUNT(*) AS n FROM sessions WHERE id = ${hashToken(token)} AND expires_at > NOW()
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
