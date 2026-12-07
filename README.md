# Moje akce

Přehled akcí, které pořádám, a veřejný web, kde se na ně lidé registrují.
Bun + MySQL/MariaDB, vanilla JS, žádné npm závislosti.

## Architektura: 3 služby, 1 databáze

```
                 ┌──────────────────────────────┐
  návštěvníci ──▶│ web   :3000  src/web.ts      │──┐
                 │ veřejný, bez přihlášení      │  │
                 └──────────────────────────────┘  │
                 ┌──────────────────────────────┐  │   ┌──────────────────────────┐
  já (admin) ───▶│ admin :3001  src/admin.ts    │──┼──▶│ MySQL/MariaDB na serveru │
                 │ s přihlášením                │  │   │ (mimo compose, zálohy)   │
                 └──────────────────────────────┘  │   └──────────────────────────┘
                 ┌──────────────────────────────┐  │
  revizor ──────▶│ check :3002  src/revizor.ts  │──┘
                 │ heslo revizora               │
                 └──────────────────────────────┘
```

- **Jeden repozitář, jeden image** (`Dockerfile`). Služby se liší jen příkazem
  (`bun src/admin.ts` / `bun src/web.ts` / `bun src/revizor.ts`) a portem. Každá má vlastní
  (sub)doménu, např. check.nahranekodu.cz pro kontrolu vstupu.
- **`src/db.ts`** – sdílené připojení, schéma a veškeré SQL. Všechny služby při startu volají
  `migrate()`; běží pod zámkem `GET_LOCK`, takže současný start nevadí.
- **`src/admin.ts`** – administrace: přehled akcí, přidání akce v modálním okně (tlačítko
  „+ Přidat akci“ v hlavičce), obsazenost, zveřejnění, detail se seznamem registrací, smazání
  registrace, export CSV.
- **`src/revizor.ts`** – kontrola vstupu pro revizora (samostatná služba `check`),
  viz [Kontrola vstupu](#kontrola-vstupu-revizor).
- **`src/web.ts`** – veřejný web: seznam nadcházejících veřejných akcí a registrační formulář.
  HTML se skládá na serveru, CSS je vložené do stránky, žádný JavaScript – jeden request
  na stránku, formulář funguje i bez JS.
- **Databáze není v compose.** Běží na hostiteli (hlavním serveru), kde se zálohuje spolu
  s ostatními databázemi. Kontejnery na ni vidí přes `host.docker.internal`.

## Spuštění přes docker compose

1. Zkopíruj vzor proměnných a vyplň je:

   ```sh
   cp .env.example .env
   ```

   ```sh
   DATABASE_URL=mysql://kalendar:heslo@host.docker.internal:3306/kalendar
   ADMIN_USER=admin
   ADMIN_PASSWORD=silne-heslo
   PUBLIC_URL=https://akce.example.cz     # adresa veřejného webu (pro odkazy z adminu)
   REVIZOR_PASSWORD=jine-heslo            # přihlášení revizora (služba check)
   ```

2. Spusť:

   ```sh
   docker compose up -d --build
   docker compose logs -f          # každá služba vypíše, kam se připojila
   ```

   - veřejný web: http://localhost:3000
   - administrace: http://localhost:3001
   - kontrola vstupu: http://localhost:3002

Při prvním startu se schéma doplní samo (viz [Schéma](#schéma)), stávající data zůstanou.

**Databáze na Linuxovém serveru:** `host.docker.internal` míří díky `extra_hosts: host-gateway`
na hostitele. MariaDB ale musí poslouchat i na rozhraní Dockeru (ne jen `127.0.0.1`, viz
`bind-address`) a uživatel DB musí mít povolený přístup ze sítě kontejnerů, např.
`'kalendar'@'172.%'`. Porty 3000/3001/3002 typicky schováš za reverzní proxy s HTTPS, každý na vlastní
(sub)doménu (např. `check.nahranekodu.cz` → 3002). Proxy má posílat `X-Forwarded-Proto: https`,
aby cookie dostaly příznak `Secure`.

## Proměnné prostředí

| Proměnná         | Služba     | Povinná | Výchozí                    | Popis |
|------------------|------------|---------|----------------------------|-------|
| `DATABASE_URL`   | všechny    | ano¹    | –                          | `mysql://uzivatel:heslo@host:3306/databaze` (i `mariadb://`) |
| `DB_USER`, `DB_NAME`, `DB_SOCKET` / `DB_HOST`, `DB_PASSWORD`, `DB_PORT` | všechny | ano¹ | – | Alternativa k `DATABASE_URL`, předává ji VPS Centrum; socket má přednost, když v kontejneru existuje |
| `PORT`           | všechny    | ne      | admin `3001`, web `3000`, check `3002` | Port HTTP serveru |
| `NODE_ENV`       | všechny    | ne      | `production` v image       | Mimo `production` se admin stránky sestavují při každém načtení |
| `ADMIN_USER`     | admin      | ano     | –                          | Přihlašovací jméno |
| `ADMIN_PASSWORD` | admin      | ano     | –                          | Heslo |
| `PUBLIC_URL`     | admin      | ne      | – (compose: `http://localhost:3000`) | Základní adresa veřejného webu; bez ní admin odkaz na stránku akce neukáže |
| `SESSION_DAYS`   | admin      | ne      | `30`                       | Jak dlouho platí přihlášení |
| `REVIZOR_PASSWORD` | check    | ano     | –                          | Heslo revizora pro kontrolu vstupu |
| `SITE_TITLE`     | web        | ne      | `Akce`                     | Název v hlavičce veřejného webu |

¹ buď `DATABASE_URL`, nebo `DB_*`; když je nastavená kterákoli `DB_*`, použijí se ony.

Pozor: prázdné nebo chybějící `DB_PASSWORD` bere Bun jako „heslo nezadané“ a zkusí heslo
z obecných proměnných prostředí (např. `PASSWORD`, kterou Bun načte i z `.env`).
Speciální znaky v hesle (`@ : / ? #` …) je v URL potřeba zakódovat:
`bun -e 'console.log(encodeURIComponent("p@ss/word"))'`.

## Lokální vývoj bez Dockeru

Potřebuješ [Bun](https://bun.sh) (≥ 1.2, testováno na 1.4) a MySQL/MariaDB. Z hostitele je
DB na `127.0.0.1`, ne na `host.docker.internal`, proto `DATABASE_URL` předej přímo:

```sh
export DATABASE_URL='mysql://kalendar:heslo@127.0.0.1:3306/kalendar'
ADMIN_USER=admin ADMIN_PASSWORD='silne-heslo' PUBLIC_URL=http://localhost:3000 bun src/admin.ts
bun src/web.ts
REVIZOR_PASSWORD='jine-heslo' bun src/revizor.ts
```

## Schéma

Vytváří a doplňuje ho `migrate()` v `src/db.ts` při startu každé služby. Je idempotentní
(sloupce a indexy se přidávají jen když chybí, kontrola přes `information_schema`) a data
nemaže.

- `events` – akce. Nově:
  - `slug` (unikátní) – adresa veřejné stránky `/e/:slug`. Existujícím akcím se dopočítá
    z názvu (`Webinář: Docker & Bun!` → `webinar-docker-bun`, při shodě `-2`, `-3`…).
    Při přejmenování akce se nemění, takže rozeslané odkazy fungují dál.
  - `is_public` – akce je na veřejném webu a jde se na ni registrovat. Stávající akce
    jsou po migraci neveřejné, zveřejníš je v administraci.
- `registrations` – `id, event_id, name, email, code, checked_in_at, created_at`,
  `UNIQUE(event_id, email)`, `UNIQUE(event_id, code)`, smazáním akce zmizí i její registrace
  (`ON DELETE CASCADE`). `code` je náhodný 6místný kód pro vstup (stávajícím registracím
  se při migraci dopočítá), `checked_in_at` čas potvrzení příchodu.
- `sessions` – přihlášení; `role` = `admin` (administrace) nebo `revizor` (kontrola vstupu).

## Veřejný web (`src/web.ts`)

| Cesta       | Popis |
|-------------|-------|
| `/`         | Nadcházející veřejné akce s počtem volných míst |
| `/e/:slug`  | Detail akce a formulář (jméno, e-mail); `POST` registruje a přesměruje na děkovnou zprávu |

- Registrace běží v transakci: `SELECT … FOR UPDATE` zamkne řádek akce, spočítají se
  registrace a při plné kapacitě se odmítne zprávou „Akce je obsazená“. Souběžné registrace
  na stejnou akci tak kapacitu nepřekročí.
- Po registraci děkovná stránka ukáže **6místný kód pro vstup** (`?ok=1&kod=…`, přežije
  obnovení stránky). E-mailem se zatím neposílá.
- Opakovaný e-mail (bez ohledu na velikost písmen) dostane přátelskou hlášku, ne chybu
  (kód se z bezpečnostních důvodů znovu neukáže, zná ho pořadatel z administrace).
- Na proběhlou nebo neveřejnou akci se registrovat nejde. „Nadcházející“ se počítá podle
  hodin databázového serveru; celodenní akce platí do konce dne.
- Poznámka k akci je interní a na veřejném webu se nezobrazuje.
- Proti robotům je ve formuláři skryté pole (honeypot). Stránky posílají přísnou CSP
  (žádné skripty).

## Kontrola vstupu (revizor)

Samostatná služba `check` (`src/revizor.ts`, port 3002) pro vlastní subdoménu, např.
`check.nahranekodu.cz`. Mobilní stránky bez JavaScriptu (serverové HTML jako veřejný web).

| Cesta                    | Popis |
|--------------------------|-------|
| `/`                      | Přihlášení, po něm výběr akce |
| `/akce/:id`              | Zadání kódu; `?kod=123456` ukáže, komu patří |
| `POST /akce/:id/prichod` | Potvrzení příchodu (`kod`) |
| `POST /akce/:id/zrusit`  | Vrácení potvrzení (`id`) |

1. Revizor se přihlásí jen heslem `REVIZOR_PASSWORD` (session na 2 dny, role `revizor`,
   cookie `rsid`). Session revizora administrace nepřijme, i kdyby běžely na stejné doméně.
2. Vybere akci (akce s registracemi od včerejška dál, u každé „Dorazilo X z Y“).
3. Zadá 6místný kód (mezery nevadí) → uvidí jméno a e-mail a tlačítko **Potvrdit příchod**.
   - Kód už potvrzený → varování „Už dorazil/a“ s časem.
   - Kód z jiné akce → hláška, ke které akci patří.
4. Po potvrzení se vrátí na zadání dalšího kódu; omyl jde hned vrátit odkazem **Vrátit**.

Admin vidí kód a čas příchodu v detailu akce i v CSV exportu.

## Administrace (`src/admin.ts`)

- `/login`, `/logout`; session v tabulce `sessions` (cookie `sid`, `HttpOnly`, `SameSite=Lax`,
  za HTTPS `Secure`). Bez přihlášení stránky přesměrují na `/login` a `/api/*` vrací `401`.
- Přehled má záložky **Nadcházející** a **Archiv** (`#archiv`), sloupec **Obsazenost**
  („12 / 30“, bez kapacity „12 / ∞“) a přepínač **Veřejná**, který se ukládá hned.
- Kliknutím na název se otevře **detail akce** (`#akce/12`): údaje, odkaz na veřejnou stránku
  (z `PUBLIC_URL`), seznam registrací (jméno, e-mail, čas), smazání registrace a export CSV.
- Inline editace: **Upravit**, `Enter` uloží, `Esc` zruší.

### API

| Metoda   | Cesta                                 | Popis |
|----------|---------------------------------------|-------|
| `GET`    | `/api/config`                         | `{ public_url }` |
| `GET`    | `/api/events`                         | Seznam akcí (vč. `slug`, `is_public`, `registered`); `?status=planned` |
| `POST`   | `/api/events`                         | Vytvoření akce → `201` |
| `GET`    | `/api/events/:id`                     | Detail akce |
| `PATCH`  | `/api/events/:id`                     | Částečná úprava (pošli jen měněná pole) |
| `DELETE` | `/api/events/:id`                     | Smazání (i s registracemi) → `204` |
| `GET`    | `/api/events/:id/registrations`       | Registrace akce (vč. `code`, `checked_in_at`) |
| `GET`    | `/api/events/:id/registrations.csv`   | Export CSV (UTF-8 s BOM, oddělovač `;` pro český Excel) |
| `DELETE` | `/api/registrations/:id`              | Smazání registrace → `204` |

Pole akce: `title` (povinné, max. 200), `starts_at` (povinné, `YYYY-MM-DD` nebo
`YYYY-MM-DDTHH:MM`), `place` (max. 200), `capacity` (celé číslo ≥ 0, prázdné = bez omezení),
`status` (`planned` | `confirmed` | `done`), `note`, `is_public` (bool). Chyby vrací
`{ "error": "…" }`.

```sh
curl -c jar.txt -d user=admin -d password=silne-heslo localhost:3001/login
curl -b jar.txt -X POST localhost:3001/api/events -H 'Content-Type: application/json' \
  -d '{"title":"Webinář Docker","starts_at":"2026-12-01T18:00","capacity":100,"is_public":true}'
curl -b jar.txt -X PATCH localhost:3001/api/events/1 -d '{"is_public":false}'
```

## Struktura

```
compose.yaml              služby admin + web (jeden image), DB je externí
Dockerfile                image pro všechny služby (výchozí CMD = admin)
.env.example              vzor proměnných pro compose
src/db.ts                 sdílený přístup k DB, schéma a migrace
src/admin.ts              administrace (Bun.serve, přihlášení, JSON API)
src/web.ts                veřejný web (serverové HTML, registrace)
src/revizor.ts            kontrola vstupu pro revizora (služba check)
src/html.ts               sdílené serverové HTML (escapování, stránka) pro web.ts a revizor.ts
public/index.html, app.js, style.css, login.html   frontend administrace
public/web.css            styly veřejného webu a kontroly vstupu (vkládají se do stránky)
scripts/import-sqlite.ts  jednorázový import ze staré SQLite DB
```

## Import ze SQLite

Starší verze ukládala akce do `data/events.db`. Skript je přenese do MySQL (SQLite otevírá jen
pro čtení, existující akce přeskočí, slug dopočítá, akce budou neveřejné):

```sh
bun run scripts/import-sqlite.ts --dry-run
bun run scripts/import-sqlite.ts [cesta/k/events.db]
```

## Zálohy

Data (akce, registrace, sessions) jsou v MySQL/MariaDB na serveru a zálohují se spolu
s jeho databázemi. Kontejnery nic neukládají. Ruční záloha a obnova:

```sh
mysqldump -u kalendar -p kalendar > moje-akce.sql
mysql -u kalendar -p kalendar < moje-akce.sql
```

## Provoz jako Docker aplikace ve VPS Centru (bez compose)

VPS Centrum (Váš Hosting) spouští `Dockerfile` jako jednu aplikaci a připojení k DB předává
v `DB_HOST`, `DB_USER`, `DB_NAME`, `DB_SOCKET` (heslo případně doplň do `DB_PASSWORD`).
Výchozí `CMD` image spouští administraci, takže dosavadní nasazení funguje beze změny
(nastav `ADMIN_USER`, `ADMIN_PASSWORD`, `PUBLIC_URL`; `PORT` nastavuje platforma).
Veřejný web a kontrola vstupu jsou další aplikace ze stejného kódu s příkazem
`bun src/web.ts`, resp. `bun src/revizor.ts`
(jestli jde příkaz ve VPS Centru přepsat, jsem neověřoval; jinak použij docker compose).

Zip pro nahrání obsahuje jen kód – nikdy `.env` ani `data/`:

```sh
rm -f deploy.zip
zip -r deploy.zip Dockerfile .dockerignore compose.yaml src public -x '*.DS_Store'
```
