/**
 * Texty e-mailů pro registrované: potvrzení registrace, zrušení akce a připomínka den předem.
 * Čisté funkce bez DB. Volá je db.ts při zařazení do fronty, takže ve frontě je uložené
 * přesně to, co odejde.
 *
 * HTML je stavěné tabulkami s inline styly (Gmail ani Outlook nečtou <style> spolehlivě),
 * hodnoty escapuje šablona `html`. Interní poznámka akce (`note`) se sem nikdy nedostane.
 */
import { html, formatDate, type Safe } from "./html";

export type MailKind = "confirm" | "cancel" | "reminder";

export const MAIL_KIND_LABELS: Record<MailKind, string> = {
  confirm: "Potvrzení registrace",
  cancel: "Zrušení akce",
  reminder: "Připomínka",
};

export type MailEvent = {
  title: string;
  slug: string;
  /** `YYYY-MM-DD` nebo `YYYY-MM-DDTHH:MM` (místní čas akce). */
  starts_at: string;
  place: string | null;
};

export type MailRecipient = { name: string; code: string };

export type RenderedMail = { subject: string; text: string; html: string };

const site = () => process.env.SITE_TITLE?.trim() || "Akce";
/** Adresa veřejného webu (bez lomítka na konci), null = odkazy se vynechají. */
const publicUrl = () => (process.env.PUBLIC_URL ?? "").trim().replace(/\/+$/, "") || null;

// Barvy jako na veřejném webu (světlé téma – tmavé režimy klientů si barvy přizpůsobí samy).
const C = {
  bg: "#f7f7f5",
  surface: "#ffffff",
  text: "#1f2328",
  muted: "#6b7280",
  border: "#e3e3df",
  accent: "#2f6fdb",
  danger: "#c2410c",
};
const FONT = "font-family:system-ui,-apple-system,'Segoe UI',Roboto,Arial,sans-serif;";
const MONO = "font-family:ui-monospace,'SF Mono',Menlo,Consolas,'Courier New',monospace;";

type Content = {
  subject: string;
  /** Krátký text, který klienti ukazují v seznamu zpráv vedle předmětu. */
  preheader: string;
  heading: string;
  headingColor: string;
  intro: string;
  showCode: boolean;
  codeHint: string;
  link: { href: string; label: string } | null;
};

function content(kind: MailKind, ev: MailEvent): Content {
  const url = publicUrl();
  const eventLink = url ? { href: `${url}/e/${encodeURIComponent(ev.slug)}`, label: "Detail akce" } : null;
  const when = formatDate(ev.starts_at);
  switch (kind) {
    case "confirm":
      return {
        subject: `Registrace potvrzena: ${ev.title}`,
        preheader: `${when}. Tvůj kód pro vstup je v e-mailu.`,
        heading: "Registrace potvrzena",
        headingColor: C.text,
        intro: `díky za registraci na akci „${ev.title}“. Těšíme se na tebe.`,
        showCode: true,
        codeHint: "U vstupu ho nahlas nebo ukaž tento e-mail.",
        link: eventLink,
      };
    case "reminder":
      return {
        subject: `Zítra: ${ev.title}`,
        preheader: `Připomínka: ${when}${ev.place ? `, ${ev.place}` : ""}.`,
        heading: "Zítra se vidíme",
        headingColor: C.text,
        intro: `připomínáme, že zítra je akce „${ev.title}“, na kterou ses registroval/a.`,
        showCode: true,
        codeHint: "Nezapomeň na něj, u vstupu ho nahlásíš.",
        link: eventLink,
      };
    case "cancel":
      return {
        subject: `Akce zrušena: ${ev.title}`,
        preheader: `Akce ${when} se nekoná.`,
        heading: "Akce se nekoná",
        headingColor: C.danger,
        intro: `je nám líto, ale akce „${ev.title}“ je zrušená. Tvoje registrace tím propadá, nemusíš nic dělat.`,
        showCode: false,
        codeHint: "",
        link: url ? { href: `${url}/`, label: "Další akce" } : null,
      };
  }
}

export function renderEmail(kind: MailKind, ev: MailEvent, reg: MailRecipient): RenderedMail {
  const c = content(kind, ev);
  const when = formatDate(ev.starts_at);
  const footer = `${site()} · E-mail ti přišel, protože ses registroval/a na akci „${ev.title}“.`;

  // ---------- text ----------
  const text = [
    `Ahoj ${reg.name},`,
    "",
    c.intro,
    "",
    ...(c.showCode ? [`Kód pro vstup: ${reg.code}`, c.codeHint, ""] : []),
    `Akce: ${ev.title}`,
    `Kdy:  ${when}`,
    ...(ev.place ? [`Kde:  ${ev.place}`] : []),
    ...(c.link ? ["", `${c.link.label}: ${c.link.href}`] : []),
    "",
    "-- ",
    footer,
    "",
  ].join("\n");

  // ---------- HTML ----------
  const row = (label: string, value: string) => html`<tr>
<td style="${FONT}padding:4px 12px 4px 0;color:${C.muted};font-size:14px;vertical-align:top;white-space:nowrap;">${label}</td>
<td style="${FONT}padding:4px 0;color:${C.text};font-size:15px;vertical-align:top;">${value}</td>
</tr>`;

  const code: Safe | string = c.showCode
    ? html`<tr><td style="padding:8px 24px 4px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.bg};border:1px solid ${C.border};border-radius:8px;">
<tr><td align="center" style="padding:14px 12px 0;${FONT}font-size:13px;font-weight:600;color:${C.muted};">Kód pro vstup</td></tr>
<tr><td align="center" style="padding:4px 12px 6px;${MONO}font-size:34px;line-height:40px;font-weight:700;letter-spacing:6px;color:${C.text};">${reg.code}</td></tr>
<tr><td align="center" style="padding:0 12px 14px;${FONT}font-size:13px;color:${C.muted};">${c.codeHint}</td></tr>
</table>
</td></tr>`
    : "";

  const button: Safe | string = c.link
    ? html`<tr><td style="padding:8px 24px 24px;">
<a href="${c.link.href}" style="${FONT}display:inline-block;background:${C.accent};color:#ffffff;font-size:15px;font-weight:600;text-decoration:none;padding:11px 20px;border-radius:8px;">${c.link.label}</a>
</td></tr>`
    : html`<tr><td style="padding:0 0 16px;"></td></tr>`;

  const doc = html`<!doctype html>
<html lang="cs">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${c.subject}</title>
</head>
<body style="margin:0;padding:0;background:${C.bg};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${c.preheader}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.bg};">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:${C.surface};border:1px solid ${C.border};border-radius:10px;">
<tr><td style="padding:24px 24px 0;${FONT}font-size:13px;font-weight:700;color:${C.muted};text-transform:uppercase;letter-spacing:1px;">${site()}</td></tr>
<tr><td style="padding:8px 24px 0;${FONT}font-size:24px;line-height:30px;font-weight:700;color:${c.headingColor};">${c.heading}</td></tr>
<tr><td style="padding:16px 24px 8px;${FONT}font-size:16px;line-height:24px;color:${C.text};">Ahoj ${reg.name},<br>${c.intro}</td></tr>
${code}
<tr><td style="padding:12px 24px 8px;">
<table role="presentation" cellpadding="0" cellspacing="0">
${row("Akce", ev.title)}
${row("Kdy", when)}
${ev.place ? row("Kde", ev.place) : ""}
</table>
</td></tr>
${button}
</table>
<p style="${FONT}max-width:560px;margin:16px auto 0;padding:0 12px;font-size:12px;line-height:18px;color:${C.muted};">${footer}</p>
</td></tr>
</table>
</body>
</html>`;

  return { subject: c.subject, text, html: doc.value };
}
