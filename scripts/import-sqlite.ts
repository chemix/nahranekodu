/**
 * Jednorázový přenos akcí ze SQLite (původní data/events.db) do MySQL/MariaDB.
 *
 *   DATABASE_URL=mysql://… bun run scripts/import-sqlite.ts [cesta/k/events.db] [--dry-run]
 *
 * SQLite soubor se otevírá jen pro čtení. Akce se stejným názvem a začátkem, které
 * v MySQL už jsou, se přeskočí, takže skript jde bezpečně pustit opakovaně.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { STATUSES, MAX_LEN, migrate, importEvent, close, type EventInput, type Status } from "../src/db";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const file = args.find((a) => !a.startsWith("--")) ?? "data/events.db";

if (!existsSync(file)) {
  console.error(`Soubor ${file} neexistuje.`);
  process.exit(1);
}

const sqlite = new Database(file, { readonly: true });
const rows = sqlite.query("SELECT * FROM events ORDER BY starts_at, id").all() as any[];
sqlite.close();

await migrate();

const DATE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/;
const str = (v: unknown) => (v === null || v === undefined || String(v).trim() === "" ? null : String(v).trim());

let inserted = 0;
let skipped = 0;
let invalid = 0;

for (const r of rows) {
  const e: EventInput = {
    title: str(r.title) ?? "",
    starts_at: str(r.starts_at) ?? "",
    place: str(r.place),
    capacity: r.capacity === null || r.capacity === "" ? null : Number(r.capacity),
    status: (str(r.status) ?? "planned") as Status,
    note: str(r.note),
    is_public: false, // zveřejnit jde až v administraci
  };
  const problem =
    !e.title ? "chybí název" :
    e.title.length > MAX_LEN.title ? "příliš dlouhý název" :
    (e.place?.length ?? 0) > MAX_LEN.place ? "příliš dlouhé místo" :
    (e.note?.length ?? 0) > MAX_LEN.note ? "příliš dlouhá poznámka" :
    !DATE_RE.test(e.starts_at) ? `neplatné datum „${e.starts_at}“` :
    e.capacity !== null && (!Number.isInteger(e.capacity) || e.capacity < 0) ? "neplatná kapacita" :
    !STATUSES.includes(e.status) ? `neznámý stav „${e.status}“` :
    null;
  if (problem) {
    console.warn(`! #${r.id} přeskočeno (${problem})`);
    invalid++;
    continue;
  }

  if (dryRun) {
    console.log(`  #${r.id} ${e.starts_at} ${e.title}`);
    continue;
  }
  if (await importEvent(e, str(r.created_at))) {
    console.log(`+ #${r.id} ${e.starts_at} ${e.title}`);
    inserted++;
  } else {
    console.log(`= #${r.id} ${e.starts_at} ${e.title} (už existuje)`);
    skipped++;
  }
}

await close();

console.log(
  dryRun
    ? `Zkouška nanečisto: ${rows.length - invalid} akcí k importu, ${invalid} neplatných. Nic se nezapsalo.`
    : `Hotovo: ${inserted} vloženo, ${skipped} už existovalo, ${invalid} neplatných (z ${rows.length}).`,
);
