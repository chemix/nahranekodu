# Moje akce – jeden image pro obě služby (administrace i veřejný web).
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
# PORT: výchozí 3001 (admin) a 3000 (web), compose i VPS Centrum ho nastavují samy.
# Bun.serve() poslouchá na 0.0.0.0, což platforma vyžaduje.
ENV NODE_ENV=production

EXPOSE 3000 3001

# Běží jako root: VPS Centrum připojí složku aplikace jako /app a ta patří na serveru
# jinému uživateli, neprivilegovaný `bun` by ji nemusel smět číst.

# Výchozí je administrace (dosavadní chování). Veřejný web: `bun src/web.ts`,
# v compose.yaml to řeší `command` u každé služby.
CMD ["bun", "src/admin.ts"]
