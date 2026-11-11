# Moje akce

Minimalistický interní přehled akcí, které pořádám. Bun + MySQL/MariaDB, vanilla JS,
žádné npm závislosti. Přístup je chráněný přihlášením (jeden uživatel z proměnných prostředí).

## Spuštění

Potřebuješ [Bun](https://bun.sh) (≥ 1.2.x, testováno na 1.4) a databázi MySQL nebo MariaDB
(stačí prázdná DB a uživatel s právy na ni).

```sh
DATABASE_URL='mysql://kalendar:heslo@127.0.0.1:3306/kalendar' \
ADMIN_USER=admin ADMIN_PASSWORD='silne-heslo' \
bun run src/server.ts
```

Pak otevři http://localhost:3000 a přihlas se. Na serveru se místo `DATABASE_URL` použijí
proměnné `DB_*`, které předává platforma (viz níže).

Pohodlnější je dát proměnné do `.env` v kořeni projektu (Bun ho načte sám, je v `.gitignore`
i `.dockerignore`):

```sh
DATABASE_URL=mysql://kalendar:heslo@127.0.0.1:3306/kalendar
ADMIN_USER=admin
ADMIN_PASSWORD=silne-heslo
```

Na testovacím serveru je připravená DB `test_kalendar` a uživatel `test` bez hesla
(přes socket MariaDB); vzor je v `env.example`: `cp env.example .env`. Prázdné `DB_PASSWORD`
funguje jen tehdy, když v prostředí ani v `.env` není `PASSWORD` (viz upozornění níže).

Tabulky `events` a `sessions` se vytvoří automaticky při startu (`CREATE TABLE IF NOT EXISTS`,
InnoDB, utf8mb4). Když některá proměnná chybí nebo se nejde připojit k DB, server skončí
s chybovou hláškou.

### Proměnné prostředí

Připojení k DB jde zadat dvěma způsoby. Když je nastavená kterákoli z proměnných `DB_*`,
použijí se ony, jinak `DATABASE_URL`.

| Proměnná         | Povinná | Výchozí | Popis                                                        |
|------------------|---------|---------|--------------------------------------------------------------|
| `DB_USER`        | ano¹    | –       | Uživatel databáze                                            |
| `DB_NAME`        | ano¹    | –       | Název databáze                                               |
| `DB_SOCKET`      | ano¹ ²  | –       | Cesta k unix socketu MariaDB; použije se, když soubor existuje |
| `DB_HOST`        | ano¹ ²  | –       | Host pro TCP (i `host:port`), záloha, když socket není       |
| `DB_PORT`        | ne      | `3306`  | Port pro TCP                                                 |
| `DB_PASSWORD`    | ne      | –       | Heslo (bez něj se jde přihlásit jen přes socket s `unix_socket` autentizací) |
| `DATABASE_URL`   | ano³    | –       | `mysql://uzivatel:heslo@host:3306/databaze` (i `mariadb://`), pro lokální vývoj |
| `ADMIN_USER`     | ano     | –       | Přihlašovací jméno                                           |
| `ADMIN_PASSWORD` | ano     | –       | Heslo                                                        |
| `PORT`           | ne      | `3000`  | Port HTTP serveru (ve VPS Centru ho nastavuje platforma)     |
| `SESSION_DAYS`   | ne      | `30`    | Jak dlouho platí přihlášení                                  |
| `NODE_ENV`       | ne      | –       | `production` vypne dev režim (minifikace, stránky se nesestavují při každém načtení) |

¹ při připojení přes `DB_*` · ² stačí jedna z nich · ³ když nejsou nastavené `DB_*`

Při startu se do logu vypíše, kam se aplikace připojila (např.
`DB kalendar@socket /var/run/mysqld/mysqld.sock/kalendar`), heslo ne.

Pozor: prázdné nebo chybějící `DB_PASSWORD` bere Bun jako „heslo nezadané“ a zkusí heslo
z obecných proměnných prostředí (např. `PASSWORD`, kterou Bun načte i z `.env`).

Speciální znaky v hesle k DB (`@ : / ? #` …) je v URL potřeba zakódovat:
`bun -e 'console.log(encodeURIComponent("p@ss/word"))'`.

## Přihlášení

- `/login` – formulář (jméno + heslo z `ADMIN_USER` / `ADMIN_PASSWORD`), `/logout` – odhlášení
  (tlačítko **Odhlásit** v hlavičce).
- Po přihlášení vznikne session v tabulce `sessions`: náhodný 256bitový token jde do cookie
  `sid` (`HttpOnly`, `SameSite=Lax`, za HTTPS i `Secure`), v DB je uložený jen jeho SHA-256
  a čas vypršení. Přihlášení tak přežije restart i redeploy kontejneru.
- Bez přihlášení přesměrují všechny stránky na `/login` a `/api/*` vrací `401`.
- Špatné heslo odpoví až po 1 s, aby hádání hesla bylo pomalé.
- Odhlášení všech zařízení: `DELETE FROM sessions;` v databázi.

## Import ze SQLite

Starší verze aplikace ukládala akce do `data/events.db` (SQLite). Jednorázový skript je přenese
do MySQL. SQLite soubor otevírá jen pro čtení. Akce se stejným názvem a začátkem, které už
v MySQL jsou, přeskočí, takže ho jde pustit znovu bez duplicit.

```sh
bun run scripts/import-sqlite.ts --dry-run              # jen vypíše, co by importoval
bun run scripts/import-sqlite.ts                        # data/events.db → DATABASE_URL
bun run scripts/import-sqlite.ts cesta/jina.db
```

Do MySQL na serveru se jde importovat i z vlastního počítače, pokud je DB dostupná zvenku
(nebo přes SSH tunel: `ssh -L 3307:127.0.0.1:3306 server` a `DATABASE_URL=mysql://…@127.0.0.1:3307/…`).

## Struktura

```
src/server.ts             Bun.serve() – routy, přihlášení, validace, JSON API
src/db.ts                 veškerý přístup k DB (Bun.SQL, tagged templates)
public/index.html         hlavní stránka
public/login.html         přihlašovací stránka
public/app.js             frontend – výpis, filtr, přidání, inline editace, mazání
public/style.css          styly vč. mobilního zobrazení
scripts/import-sqlite.ts  jednorázový import ze staré SQLite DB
```

Stránky se sestavují při startu vestavěným `Bun.build` do paměti a server je vrací až po
kontrole přihlášení (HTML import by Bun servíroval komukoli). V dev režimu se sestavují
znovu při každém načtení stránky.

## API

Všechny endpointy vyžadují přihlášení (cookie `sid`), jinak vrací `401`.

| Metoda   | Cesta              | Popis                                              |
|----------|--------------------|----------------------------------------------------|
| `GET`    | `/api/events`      | Seznam akcí seřazený podle data; `?status=planned` |
| `POST`   | `/api/events`      | Vytvoření akce → `201` + záznam                    |
| `GET`    | `/api/events/:id`  | Detail akce                                        |
| `PATCH`  | `/api/events/:id`  | Částečná úprava (pošli jen měněná pole)            |
| `DELETE` | `/api/events/:id`  | Smazání → `204`                                    |

Pole akce: `title` (povinné, max. 200 znaků), `starts_at` (povinné, `YYYY-MM-DD` nebo
`YYYY-MM-DDTHH:MM`), `place` (max. 200), `capacity` (celé číslo ≥ 0),
`status` (`planned` | `confirmed` | `done`), `note`. `id` a `created_at` doplní databáze.
Chyby vrací `{ "error": "…" }` se stavem 400/401/404.

V DB je `starts_at` typu `DATETIME` (místní čas bez zóny) a `has_time` říká, jestli akce má
čas. Celodenní akce mají `has_time = 0` a API je vrací jen jako datum.

```sh
curl -c jar.txt -d user=admin -d password=silne-heslo localhost:3000/login

curl -b jar.txt -X POST localhost:3000/api/events \
  -H 'Content-Type: application/json' \
  -d '{"title":"Webinář Docker","starts_at":"2026-12-01T18:00","place":"Online","capacity":100}'

curl -b jar.txt -X PATCH localhost:3000/api/events/1 -d '{"status":"confirmed"}'
```

## Zálohy

Data jsou v MySQL/MariaDB, takže se zálohují spolu s databázemi serveru (zálohy Váš Hosting /
VPS Centrum). Ruční záloha a obnova:

```sh
mysqldump -u kalendar -p kalendar > moje-akce.sql
mysql -u kalendar -p kalendar < moje-akce.sql
```

## Provoz na Váš Hosting (Docker aplikace ve VPS Centru)

V kořeni je `Dockerfile` (Bun 1.4 na Alpine, `NODE_ENV=production`, port z `PORT`).
VPS Centrum ho rozpozná samo (technologie `dockerfile`).

1. Ve VPS Centru založ databázi a uživatele (MariaDB na hlavním serveru).
2. Připojení k DB předává platforma sama v `DB_HOST`, `DB_USER`, `DB_NAME` a `DB_SOCKET`.
   Aplikace jde přes socket, a když v kontejneru není, tak přes TCP na `DB_HOST`.
   Pokud účet DB vyžaduje heslo, přidej `DB_PASSWORD`. Dál nastav `ADMIN_USER`
   a `ADMIN_PASSWORD`. `PORT` neposílej, nastavuje ho platforma.
3. Nahraj zip **jen s kódem**:

   ```sh
   rm -f deploy.zip
   zip -r deploy.zip Dockerfile .dockerignore src public -x '*.DS_Store'
   ```

   Do zipu nepatří `.env` (hesla) ani `data/`.

Kontejner nic neukládá: akce i sessions jsou v databázi, takže restart ani redeploy
o data ani o přihlášení nepřijde.

Lokální test image:

```sh
docker build -t moje-akce .
docker run --rm -p 3199:3000 \
  -e DB_HOST=host.docker.internal -e DB_USER=kalendar -e DB_PASSWORD=heslo -e DB_NAME=kalendar \
  -e ADMIN_USER=admin -e ADMIN_PASSWORD=silne-heslo \
  moje-akce
```

## Poznámky

- Stránka má dvě záložky: **Nadcházející** a **Archiv** (proběhlé akce, odkaz `#archiv`).
  Rozdělení dělá frontend podle místního času prohlížeče. Nadcházející jsou řazené od
  nejbližší, archiv od nejnovější. Akce bez času se počítá jako nadcházející až do konce dne.
- Inline editace: **Upravit** → úprava v řádku, `Enter` uloží, `Esc` zruší.
