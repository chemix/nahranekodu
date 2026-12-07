/**
 * Místní čas aplikace (Europe/Prague).
 *
 * Bun.SQL nastavuje každé spojení na `time_zone = '+00:00'`, takže NOW() a CURRENT_TIMESTAMP
 * z aplikace jsou v UTC a časová razítka (created_at, checked_in_at, sessions, emails…) se tak
 * i ukládají. Časy akcí (`events.starts_at`) jsou naopak místní, bez zóny.
 *
 * Pravidla:
 * - razítka se ukládají v UTC a při čtení je db.ts převede funkcí `utcToLocal`;
 * - kde se porovnává se `starts_at`, nepoužívá se NOW()/CURDATE(), ale `localNow()` jako parametr.
 *
 * Bun má data časových pásem v sobě, funguje to i v Alpine bez tzdata.
 */

export const TIME_ZONE = "Europe/Prague";

const FMT = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/** Okamžik → místní `YYYY-MM-DD HH:MM:SS`. */
export function localDateTime(d: Date = new Date()): string {
  const p = Object.fromEntries(FMT.formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** `YYYY-MM-DD` posunuté o `n` dní. */
export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Teď v místním čase: `datetime` (`YYYY-MM-DD HH:MM:SS`), `date` (`YYYY-MM-DD`), `hour`. */
export function localNow() {
  const datetime = localDateTime();
  return { datetime, date: datetime.slice(0, 10), hour: Number(datetime.slice(11, 13)) };
}

/** UTC razítko z DB (`YYYY-MM-DD HH:MM:SS`) → místní čas ve stejném formátu. */
export function utcToLocal(s: string): string;
export function utcToLocal(s: string | null | undefined): string | null;
export function utcToLocal(s: string | null | undefined): string | null {
  if (!s) return null;
  return localDateTime(new Date(`${s.replace(" ", "T")}Z`));
}

/** Místní `YYYY-MM-DD[ HH:MM:SS]` → UTC `YYYY-MM-DD HH:MM:SS` (pro porovnání s razítky v DB). */
export function localToUtc(s: string): string {
  const local = s.length === 10 ? `${s} 00:00:00` : s;
  const asUtc = Date.parse(`${local.replace(" ", "T")}Z`);
  // Posun pásma v daném okamžiku; druhý průchod opraví přechod letního času.
  let t = asUtc - (Date.parse(`${localDateTime(new Date(asUtc)).replace(" ", "T")}Z`) - asUtc);
  t = asUtc - (Date.parse(`${localDateTime(new Date(t)).replace(" ", "T")}Z`) - t);
  return new Date(t).toISOString().slice(0, 19).replace("T", " ");
}
