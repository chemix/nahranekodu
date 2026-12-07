/**
 * Minimální SMTP klient bez závislostí (Bun.connect), jen pro odesílání z fronty e-mailů.
 *
 *   secure = "tls"       implicitní TLS od prvního bajtu (port 465) – doporučeno
 *   secure = "starttls"  prostý TCP a pak STARTTLS (port 587)
 *   secure = "none"      bez šifrování – jen pro lokální testovací server
 *
 * Jedno spojení na jeden e-mail (při desítkách e-mailů za den to stačí).
 * Chyby: SmtpError.permanent = true pro odpovědi 5xx (nemá smysl zkoušet znovu),
 * jinak (4xx, výpadek spojení, timeout) se e-mail zkusí později.
 */
import { randomBytes } from "node:crypto";

export type SmtpConfig = {
  host: string;
  port: number;
  secure: "tls" | "starttls" | "none";
  user?: string;
  password?: string;
  /** Jméno pro EHLO (výchozí doména odesílatele). */
  helo?: string;
};

export type Address = { email: string; name?: string | null };

export type MailMessage = {
  from: Address;
  to: Address;
  replyTo?: Address | null;
  subject: string;
  text: string;
  html: string;
  /** Doplňkové hlavičky (hodnoty jen ASCII). */
  headers?: Record<string, string>;
};

export class SmtpError extends Error {
  constructor(
    message: string,
    readonly permanent: boolean,
  ) {
    super(message);
  }
}

const TIMEOUT_MS = 30_000;

// ---------- sestavení zprávy (MIME) ----------

/** Odstraní konce řádků – hodnoty z formuláře nesmí přidat vlastní hlavičky. */
const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").trim();

/** Hodnota hlavičky: ASCII nechá být, jinak RFC 2047 encoded-words (base64, max. ~75 znaků na kus). */
export function encodeHeader(value: string): string {
  const v = oneLine(value);
  if (/^[\x20-\x7e]*$/.test(v)) return v;
  const words: string[] = [];
  let chunk = "";
  for (const ch of v) {
    // 45 bajtů UTF-8 → 60 znaků base64 + obal = pod limitem 75 znaků
    if (Buffer.byteLength(chunk + ch) > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString("base64")}?=`).join("\r\n ");
}

export function formatAddress(a: Address): string {
  const email = oneLine(a.email);
  const name = a.name ? oneLine(a.name) : "";
  if (!name) return `<${email}>`;
  // Čisté ASCII jméno bez speciálních znaků může jít přímo, jinak encoded-word.
  return /^[A-Za-z0-9 .'-]+$/.test(name) ? `"${name}" <${email}>` : `${encodeHeader(name)} <${email}>`;
}

/** „Jméno <a@b.cz>“ nebo „a@b.cz“ → Address. */
export function parseAddress(s: string): Address | null {
  const m = /^\s*(?:"?([^"<]*?)"?\s*<([^<>\s]+@[^<>\s]+)>|([^<>\s]+@[^<>\s]+))\s*$/.exec(s);
  if (!m) return null;
  return m[3] ? { email: m[3] } : { email: m[2], name: m[1]?.trim() || null };
}

const base64Lines = (s: string) => Buffer.from(s, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");

/** Datum podle RFC 5322, např. „Mon, 07 Dec 2026 09:00:00 +0000“. */
const rfcDate = (d = new Date()) => d.toUTCString().replace("GMT", "+0000");

export function buildMessage(msg: MailMessage): string {
  const domain = msg.from.email.split("@")[1] ?? "localhost";
  const boundary = `=_${randomBytes(12).toString("hex")}`;
  const headers: string[] = [
    `From: ${formatAddress(msg.from)}`,
    `To: ${formatAddress(msg.to)}`,
    ...(msg.replyTo ? [`Reply-To: ${formatAddress(msg.replyTo)}`] : []),
    `Subject: ${encodeHeader(msg.subject)}`,
    `Date: ${rfcDate()}`,
    `Message-ID: <${randomBytes(16).toString("hex")}@${domain}>`,
    "MIME-Version: 1.0",
    ...Object.entries(msg.headers ?? {}).map(([k, v]) => `${oneLine(k)}: ${oneLine(v)}`),
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  return [
    ...headers,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(msg.text),
    `--${boundary}`,
    "Content-Type: text/html; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(msg.html),
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

// ---------- spojení ----------

type Reply = { code: number; text: string };

/** Řádkové čtení odpovědí serveru nad Bun socketem (umí i přepnutí na TLS). */
class Connection {
  private buf = "";
  private replyLines: string[] = [];
  private waiting: { resolve: (r: Reply) => void; reject: (e: Error) => void } | null = null;
  private pending: Reply[] = [];
  private failure: Error | null = null;
  private socket: any = null;
  private decoder = new TextDecoder();
  /** Co se ještě nevešlo do socketu (write() může zapsat jen část), dopíše se při „drain“. */
  private outbox: Uint8Array[] = [];
  /** Po STARTTLS: původní (raw) socket dál dostává šifrovaná data – ta se musí ignorovat. */
  private upgraded = false;

  private handlers(tls: boolean) {
    const live = () => tls || !this.upgraded;
    return {
      data: (_s: any, chunk: Uint8Array) => live() && this.onData(chunk),
      drain: () => live() && this.flush(),
      close: () => live() && this.fail(new SmtpError("Server ukončil spojení.", false)),
      error: (_s: any, e: Error) => live() && this.fail(new SmtpError(`Chyba spojení: ${e.message}`, false)),
      timeout: () => live() && this.fail(new SmtpError("Server neodpovídá (timeout).", false)),
      connectError: (_s: any, e: Error) => this.fail(new SmtpError(`Nelze se připojit: ${e.message}`, false)),
      handshake: (_s: any, ok: boolean, err: Error | null) => {
        if (!ok) this.fail(new SmtpError(`TLS se nepodařilo navázat: ${err?.message ?? "neznámá chyba"}`, false));
      },
    };
  }

  async open(cfg: SmtpConfig) {
    this.socket = await Bun.connect({
      hostname: cfg.host,
      port: cfg.port,
      tls: cfg.secure === "tls" ? { serverName: cfg.host } : false,
      socket: this.handlers(cfg.secure === "tls"),
    }).catch((e: Error) => {
      throw new SmtpError(`Nelze se připojit k ${cfg.host}:${cfg.port}: ${e.message}`, false);
    });
    this.socket.timeout(TIMEOUT_MS / 1000);
  }

  /** Po odpovědi 220 na STARTTLS přepne stávající spojení na TLS. */
  upgrade(host: string) {
    this.decoder = new TextDecoder();
    this.buf = "";
    this.upgraded = true;
    const [, tls] = this.socket.upgradeTLS({ tls: { serverName: host }, socket: this.handlers(true) });
    this.socket = tls;
    this.socket.timeout(TIMEOUT_MS / 1000);
  }

  private onData(chunk: Uint8Array) {
    this.buf += this.decoder.decode(chunk, { stream: true });
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, "");
      this.buf = this.buf.slice(i + 1);
      this.replyLines.push(line);
      // „250-…“ pokračuje, „250 …“ (nebo jen „250“) je poslední řádek odpovědi.
      if (/^\d{3}(?: |$)/.test(line)) {
        const reply = { code: Number(line.slice(0, 3)), text: this.replyLines.map((l) => l.slice(4)).join("\n") };
        this.replyLines = [];
        if (this.waiting) {
          const w = this.waiting;
          this.waiting = null;
          w.resolve(reply);
        } else this.pending.push(reply);
      }
    }
  }

  private fail(e: Error) {
    if (this.failure) return;
    this.failure = e;
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = null;
      w.reject(e);
    }
  }

  read(): Promise<Reply> {
    const next = this.pending.shift();
    if (next) return Promise.resolve(next);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new SmtpError("Server neodpovídá (timeout).", false)), TIMEOUT_MS);
      this.waiting = {
        resolve: (r) => (clearTimeout(timer), resolve(r)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      };
    });
  }

  write(s: string) {
    if (this.failure) throw this.failure;
    this.outbox.push(Buffer.from(s, "utf8"));
    this.flush();
  }

  private flush() {
    while (this.outbox.length && this.socket) {
      const chunk = this.outbox[0];
      const n = this.socket.write(chunk);
      if (n < chunk.length) {
        this.outbox[0] = chunk.subarray(Math.max(n, 0));
        return;
      }
      this.outbox.shift();
    }
  }

  /** Pošle příkaz a ověří kód odpovědi. `what` je popis do chybové hlášky (bez hesel). */
  async command(line: string | null, expect: number[], what: string): Promise<Reply> {
    if (line !== null) this.write(`${line}\r\n`);
    const r = await this.read();
    if (!expect.includes(r.code)) {
      throw new SmtpError(`${what}: ${r.code} ${r.text}`.slice(0, 1000), r.code >= 500);
    }
    return r;
  }

  close() {
    try {
      this.socket?.end();
    } catch {}
  }
}

/** Odešle jeden e-mail. Při chybě vyhodí SmtpError (permanent = nemá smysl opakovat). */
export async function sendMail(cfg: SmtpConfig, msg: MailMessage, envelopeTo = msg.to.email): Promise<void> {
  const conn = new Connection();
  try {
    await conn.open(cfg);
    await conn.command(null, [220], "Úvod serveru");
    const helo = cfg.helo || msg.from.email.split("@")[1] || "localhost";
    let ehlo = await conn.command(`EHLO ${helo}`, [250], "EHLO");

    if (cfg.secure === "starttls") {
      if (!/^STARTTLS\b/im.test(ehlo.text)) throw new SmtpError("Server nenabízí STARTTLS.", false);
      await conn.command("STARTTLS", [220], "STARTTLS");
      conn.upgrade(cfg.host);
      ehlo = await conn.command(`EHLO ${helo}`, [250], "EHLO po STARTTLS");
    }

    if (cfg.user) {
      const auth = /^AUTH[ =](.*)$/im.exec(ehlo.text)?.[1]?.toUpperCase() ?? "";
      if (auth.includes("PLAIN") || !auth.includes("LOGIN")) {
        const token = Buffer.from(`\0${cfg.user}\0${cfg.password ?? ""}`).toString("base64");
        await conn.command(`AUTH PLAIN ${token}`, [235], "Přihlášení (AUTH PLAIN)");
      } else {
        await conn.command("AUTH LOGIN", [334], "Přihlášení (AUTH LOGIN)");
        await conn.command(Buffer.from(cfg.user).toString("base64"), [334], "Přihlášení – jméno");
        await conn.command(Buffer.from(cfg.password ?? "").toString("base64"), [235], "Přihlášení – heslo");
      }
    }

    await conn.command(`MAIL FROM:<${oneLine(msg.from.email)}>`, [250], "MAIL FROM");
    await conn.command(`RCPT TO:<${oneLine(envelopeTo)}>`, [250, 251], "Adresát (RCPT TO)");
    await conn.command("DATA", [354], "DATA");
    // Tečka na začátku řádku by ukončila zprávu – zdvojí se (RFC 5321, 4.5.2).
    const body = buildMessage(msg).replace(/^\./gm, "..");
    await conn.command(`${body}\r\n.`, [250], "Odeslání zprávy");
    await conn.command("QUIT", [221], "QUIT").catch(() => {});
  } catch (e) {
    if (e instanceof SmtpError) throw e;
    throw new SmtpError(`Chyba SMTP: ${(e as Error)?.message ?? e}`, false);
  } finally {
    conn.close();
  }
}
