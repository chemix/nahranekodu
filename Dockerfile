# Moje akce – jeden image pro všechny služby (administrace, veřejný web, kontrola vstupu).
# Žádné npm závislosti ani build krok: Bun sestaví HTML/CSS/JS sám při startu.
FROM oven/bun:1.4-alpine

WORKDIR /app

COPY src ./src
COPY public ./public

# Data jsou v MySQL/MariaDB na hlavním serveru, kontejner nic neukládá.
# Proměnné prostředí (NE v image):
#   DATABASE_URL – mysql://uzivatel:heslo@host:3306/databaze (docker compose)
#   nebo DB_HOST, DB_USER, DB_NAME, DB_SOCKET (+ DB_PASSWORD) – předává VPS Centrum
#   ADMIN_USER, ADMIN_PASSWORD, PUBLIC_URL – jen pro administraci
#   REVIZOR_PASSWORD – jen pro kontrolu vstupu
#   FRONTA_PASSWORD, MAIL_TRANSPORT, MAIL_FROM, SMTP_* – jen pro frontu e-mailů (mail)
#   PUBLIC_URL, SITE_TITLE – admin, web i mail (odkazy a podpis v e-mailech)
# PORT: výchozí 3001 (admin), 3000 (web), 3002 (check) a 3003 (mail), compose i VPS Centrum ho nastavují samy.
# Bun.serve() poslouchá na 0.0.0.0, což platforma vyžaduje.
ENV NODE_ENV=production

EXPOSE 3000 3001 3002 3003

# Běží jako root: VPS Centrum připojí složku aplikace jako /app a ta patří na serveru
# jinému uživateli, neprivilegovaný `bun` by ji nemusel smět číst.

# Výchozí je administrace (dosavadní chování). Veřejný web: `bun src/web.ts`,
# kontrola vstupu: `bun src/revizor.ts`, fronta e-mailů: `bun src/mailer.ts`,
# v compose.yaml to řeší `command` u každé služby.
CMD ["bun", "src/admin.ts"]
