/**
 * Serverové HTML pro veřejný web (src/web.ts) a kontrolu vstupu (src/revizor.ts).
 * Hodnoty vložené do šablony `html` se escapují; `Safe` je už hotové HTML.
 */

export class Safe {
  constructor(readonly value: string) {}
}

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]);

function part(v: unknown): string {
  if (v instanceof Safe) return v.value;
  if (Array.isArray(v)) return v.map(part).join("");
  if (v === null || v === undefined || v === false) return "";
  return esc(String(v));
}

export function html(strings: TemplateStringsArray, ...values: unknown[]): Safe {
  let out = strings[0];
  values.forEach((v, i) => (out += part(v) + strings[i + 1]));
  return new Safe(out);
}

/** CSS sdílené oběma stránkami bez JS, vkládá se přímo do stránky. */
export const CSS = await Bun.file(new URL("../public/web.css", import.meta.url)).text();

const HEADERS = {
  "Content-Type": "text/html;charset=utf-8",
  "Cache-Control": "no-cache",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  // Stránka nepotřebuje žádný skript ani cizí zdroj.
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

/** Celá stránka: `header` je obsah horní lišty, `headers` doplní/přepíše hlavičky odpovědi. */
export function renderPage(
  title: string,
  header: Safe,
  body: Safe,
  status = 200,
  headers: Record<string, string> = {},
) {
  const doc = html`<!doctype html>
<html lang="cs">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<style>${new Safe(CSS)}</style>
</head>
<body>
<header class="site">${header}</header>
<main>
${body}
</main>
</body>
</html>`;
  return new Response(doc.value, { status, headers: { ...HEADERS, ...headers } });
}

/** `2026-12-01T18:00` → „út 1. 12. 2026 v 18:00“ (místní čas akce, bez převodu zón). */
export function formatDate(s: string) {
  const [date, time] = s.split("T");
  const [y, m, d] = date.split("-").map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("cs-CZ", { weekday: "short", timeZone: "UTC" });
  return `${wd} ${d}. ${m}. ${y}${time ? ` v ${time.slice(0, 5)}` : ""}`;
}

export const redirect = (to: string) => new Response(null, { status: 303, headers: { Location: to } });
