# Moje akce – image pro Docker aplikaci ve VPS Centru (Váš Hosting).
# Žádné npm závislosti ani build krok: Bun sestaví HTML/CSS/JS sám při startu.
FROM oven/bun:1.4-alpine

WORKDIR /app

COPY src ./src
COPY public ./public

# Data jsou v MySQL/MariaDB na hlavním serveru, kontejner nic neukládá.
# Proměnné prostředí (NE v image):
#   DB_HOST, DB_USER, DB_NAME, DB_SOCKET – předává platforma (připojení k MariaDB
#     hlavního serveru; socket má přednost, když v kontejneru existuje), DB_PASSWORD volitelně
#   ADMIN_USER, ADMIN_PASSWORD – nastav ve VPS Centru
# PORT nastavuje platforma (= containerPort); 3000 je jen výchozí hodnota.
# Bun.serve() poslouchá na 0.0.0.0, což platforma vyžaduje.
ENV NODE_ENV=production \
    PORT=3000

EXPOSE 3000

# Běží jako root: VPS Centrum připojí složku aplikace jako /app a ta patří na serveru
# jinému uživateli, neprivilegovaný `bun` by ji nemusel smět číst.

CMD ["bun", "run", "src/server.ts"]
