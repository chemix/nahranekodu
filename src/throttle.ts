/**
 * Ochrana přihlášení proti hádání hesla (admin, revizor, fronta).
 *
 * Stav je jen v paměti procesu: každá služba má vlastní heslo i vlastní počítadla,
 * restart je vynuluje (útočník službu restartovat nemůže).
 *
 * - Podle IP: prvních FREE_FAILURES chyb projde, pak je IP zamčená na 1 min, další chyba
 *   2 min, 4 min… nejvýš MAX_LOCK. Během zámku se heslo vůbec neověřuje (ani správné
 *   neprojde). Úspěšné přihlášení počítadlo IP smaže, po FORGET_MS bez chyby se zapomene.
 * - Celkově: víc než GLOBAL_MAX chyb za GLOBAL_WINDOW (z jakýchkoli IP) zamkne přihlášení
 *   všem kromě IP, ze kterých se už někdo úspěšně přihlásil – brání rozloženému útoku
 *   z mnoha adres a zároveň nezamkne majitele.
 *
 * Kontrola i zápis chyby musí proběhnout synchronně bez `await` mezi nimi, jinak by
 * souběžné požadavky prošly všechny najednou (viz `attempt()`).
 */

const FREE_FAILURES = 5;
const BASE_LOCK_MS = 60_000;
const MAX_LOCK_MS = 60 * 60_000;
const FORGET_MS = 24 * 60 * 60_000;
const GLOBAL_MAX = 30;
const GLOBAL_WINDOW_MS = 10 * 60_000;
const KNOWN_MS = 30 * 24 * 60 * 60_000;
const MAX_ENTRIES = 10_000;

type Entry = { failures: number; lastFailure: number; lockedUntil: number };

export type Attempt = { ok: true } | { ok: false; locked: true; minutes: number } | { ok: false; locked: false };

export class LoginThrottle {
  private ips = new Map<string, Entry>();
  private known = new Map<string, number>();
  private globalFailures: number[] = [];

  constructor(private name: string) {}

  /** Minuty do odemčení, nebo 0, když IP smí zkoušet. */
  private lockedFor(ip: string, now: number): number {
    const e = this.ips.get(ip);
    if (e && e.lockedUntil > now) return Math.ceil((e.lockedUntil - now) / 60_000);
    while (this.globalFailures.length && this.globalFailures[0] <= now - GLOBAL_WINDOW_MS) this.globalFailures.shift();
    if (this.globalFailures.length >= GLOBAL_MAX && !this.isKnown(ip, now)) {
      return Math.ceil((this.globalFailures[0] + GLOBAL_WINDOW_MS - now) / 60_000);
    }
    return 0;
  }

  private isKnown(ip: string, now: number) {
    const t = this.known.get(ip);
    return t !== undefined && t > now - KNOWN_MS;
  }

  /**
   * Ověří přihlášení, pokud IP není zamčená. `check` musí být synchronní.
   * Při úspěchu smaže počítadlo IP, při chybě ho zvýší a případně IP zamkne.
   */
  attempt(ip: string, check: () => boolean): Attempt {
    const now = Date.now();
    const minutes = this.lockedFor(ip, now);
    if (minutes) return { ok: false, locked: true, minutes };

    if (check()) {
      this.ips.delete(ip);
      this.known.set(ip, now);
      this.prune(this.known);
      return { ok: true };
    }

    this.globalFailures.push(now);
    if (this.globalFailures.length === GLOBAL_MAX) {
      console.warn(`[${this.name}] ${GLOBAL_MAX} chybných přihlášení za ${GLOBAL_WINDOW_MS / 60_000} min – přihlášení zamčeno pro neznámé IP.`);
    }
    let e = this.ips.get(ip);
    if (!e || e.lastFailure <= now - FORGET_MS) e = { failures: 0, lastFailure: now, lockedUntil: 0 };
    e.failures++;
    e.lastFailure = now;
    if (e.failures >= FREE_FAILURES) {
      const lock = Math.min(BASE_LOCK_MS * 2 ** (e.failures - FREE_FAILURES), MAX_LOCK_MS);
      e.lockedUntil = now + lock;
      console.warn(`[${this.name}] ${e.failures}. chybné přihlášení z ${ip} – zamčeno na ${lock / 60_000} min.`);
    }
    this.ips.delete(ip); // znovu na konec kvůli pořadí v prune()
    this.ips.set(ip, e);
    this.prune(this.ips);
    return { ok: false, locked: false };
  }

  /** Omezí velikost map: zahodí nejstarší záznamy (Map drží pořadí vložení). */
  private prune(map: Map<string, unknown>) {
    while (map.size > MAX_ENTRIES) map.delete(map.keys().next().value!);
  }
}

const isPrivate = (ip: string) =>
  /^(::1$|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|fc|fd|fe80:)/i.test(ip.replace(/^::ffff:/i, ""));

/**
 * IP klienta. Když požadavek přišel z místní/privátní adresy (reverzní proxy, docker bridge),
 * věříme poslední položce X-Forwarded-For (tu přidala naše proxy), případně X-Real-IP.
 * Z veřejné adresy hlavičkám nevěříme – šly by podvrhnout.
 */
export function clientIp(req: Request, server: Bun.Server<any>): string {
  const peer = server.requestIP(req)?.address ?? "unknown";
  if (!isPrivate(peer)) return peer;
  const xff = req.headers.get("x-forwarded-for");
  const last = xff?.split(",").map((s) => s.trim()).filter(Boolean).pop();
  return last || req.headers.get("x-real-ip")?.trim() || peer;
}
