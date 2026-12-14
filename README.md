# Moje akce

Přehled akcí, které pořádám, a veřejný web, kde se na ně lidé registrují.
Bun + MySQL/MariaDB, vanilla JS, žádné npm závislosti.

- Kód: <https://github.com/chemix/nahranekodu>
- **Generátor proměnných prostředí:** <https://chemix.github.io/nahranekodu/>,
  viz [Generátor `.env`](#generátor-env)

## Architektura: 4 služby, 1 databáze

```
                 ┌──────────────────────────────┐
  návštěvníci ──▶│ web   :3000  src/web.ts      │──┐
                 │ veřejný, bez přihlášení      │  │
                 └──────────────────────────────┘  │
                 ┌──────────────────────────────┐  │   ┌──────────────────────────┐
  já (admin) ───▶│ admin :3001  src/admin.ts    │──┼──▶│ MySQL/MariaDB na serveru │
                 │ s přihlášením                │  │   │ (mimo compose, zálohy)   │
                 └──────────────────────────────┘  │   │  + tabulka emails =      │
                 ┌──────────────────────────────┐  │   │    fronta e-mailů        │
  revizor ──────▶│ check :3002  src/revizor.ts  │──┤   └──────────────────────────┘
                 │ heslo revizora               │  │
                 └──────────────────────────────┘  │
                 ┌──────────────────────────────┐  │        ┌──────────────┐
  já (fronta) ──▶│ mail  :3003  src/mailer.ts   │──┴───────▶│ SMTP server  │
                 │ worker + přehled fronty      │           └──────────────┘
                 └──────────────────────────────┘
```

- **Jeden repozitář, jeden image** (`Dockerfile`). Služby se liší jen příkazem
  (`bun src/admin.ts` / `bun src/web.ts` / `bun src/revizor.ts` / `bun src/mailer.ts`) a portem.
  Každá má vlastní (sub)doménu, např. check.nahranekodu.cz pro kontrolu vstupu.
- **`src/mailer.ts`** – fronta e-mailů (služba `mail`): odesílá potvrzení registrace, e-maily
  o zrušení akce a připomínky den předem, viz [Fronta e-mailů](#fronta-e-mailů).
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
  s ostatními databázemi. Kontejnery se k ní připojují přes unix socket hostitele.
  Ve VPS Centru ho do služeb připojí samo (databázi připojíš k aplikaci ve webovém rozhraní),
  na vlastním dockeru ho připojí `compose.local.yaml`.

## Spuštění přes docker compose (vlastní server)

Postup pro VPS Centrum je v [Provoz jako Docker aplikace ve VPS Centru](#provoz-jako-docker-aplikace-ve-vps-centru).

1. Zkopíruj vzor proměnných a vyplň je (nebo je vygeneruj i s hesly
   [generátorem](https://chemix.github.io/nahranekodu/)):

   ```sh
   cp .env.example .env
   ```

   ```sh
   COMPOSE_FILE=compose.yaml:compose.local.yaml   # připojí socket hostitele (jen mimo VPS Centrum)
   DB_SOCKET=/var/run/mysqld/mysqld.sock   # socket MariaDB hostitele (výchozí hodnota)
   DB_USER=kalendar
   DB_PASSWORD=heslo
   DB_NAME=kalendar
   ADMIN_USER=admin
   ADMIN_PASSWORD=silne-heslo
   PUBLIC_URL=https://akce.example.cz     # adresa veřejného webu (pro odkazy z adminu)
   REVIZOR_PASSWORD=jine-heslo            # přihlášení revizora (služba check)
   FRONTA_PASSWORD=dalsi-heslo            # přehled fronty e-mailů (služba mail)
   MAIL_TRANSPORT=log                     # log = nasucho; smtp = skutečně posílat (viz níž)
   ```

2. Spusť:

   ```sh
   docker compose up -d --build
   docker compose logs -f          # každá služba vypíše, kam se připojila
   ```

   - veřejný web: http://localhost:3000
   - administrace: http://localhost:3001
   - kontrola vstupu: http://localhost:3002
   - fronta e-mailů: http://localhost:3003

Při prvním startu se schéma doplní samo (viz [Schéma](#schéma)), stávající data zůstanou.

**Databáze:** připojení jde přes socket, takže MariaDB nemusí poslouchat na síti a uživateli
DB stačí práva `@localhost`. TCP na `localhost` uvnitř kontejneru nefunguje (míří na kontejner,
ne na hostitele) – když socket v kontejneru chybí, služba při startu vypíše
`Socket … neexistuje a DB_HOST není nastavený` (na vlastním dockeru chybí v `.env` řádek
`COMPOSE_FILE`, ve VPS Centru není k aplikaci připojená databáze). Porty 3000–3003 typicky schováš za reverzní proxy s HTTPS, každý na vlastní
(sub)doménu (např. `check.nahranekodu.cz` → 3002). Proxy má posílat `X-Forwarded-Proto: https`,
aby cookie dostaly příznak `Secure`, a `X-Forwarded-For` (nginx: `$proxy_add_x_forwarded_for`),
aby ochrana přihlášení viděla skutečnou IP návštěvníka.

**Ochrana přihlášení** (admin, check, mail; `src/throttle.ts`): každá chyba zdrží odpověď o 1 s,
po 5 chybách z jedné IP je IP zamčená na 1 min, při dalších chybách 2, 4, 8 … nejvýš 60 min
(během zámku neprojde ani správné heslo, stránka ukáže „Příliš mnoho chybných pokusů“).
Víc než 30 chyb za 10 min z libovolných IP zamkne přihlášení všem kromě IP, odkud se už někdo
úspěšně přihlásil. Stav je jen v paměti služby – restart ho vynuluje (nouzové odemčení).
Hlavičkám `X-Forwarded-For`/`X-Real-IP` služba věří jen u požadavků z loopbacku či privátní sítě
(proxy, docker), proto porty služeb nemají být z internetu dostupné napřímo.

## Proměnné prostředí

| Proměnná         | Služba     | Povinná | Výchozí                    | Popis |
|------------------|------------|---------|----------------------------|-------|
| `DB_USER`, `DB_NAME`, `DB_SOCKET` / `DB_HOST`, `DB_PASSWORD`, `DB_PORT` | všechny | ano¹ | compose: `DB_SOCKET=/var/run/mysqld/mysqld.sock` | Připojení k DB (předává je i VPS Centrum); socket má přednost, když v kontejneru existuje, jinak TCP na `DB_HOST` |
| `DATABASE_URL`   | všechny    | ano¹    | –                          | Jen bez Dockeru: `mysql://uzivatel:heslo@127.0.0.1:3306/databaze` (i `mariadb://`) |
| `PORT`           | všechny    | ne      | admin `3001`, web `3000`, check `3002`, mail `3003` | Port HTTP serveru |
| `NODE_ENV`       | všechny    | ne      | `production` v image       | Mimo `production` se admin stránky sestavují při každém načtení |
| `ADMIN_USER`     | admin      | ano     | –                          | Přihlašovací jméno |
| `ADMIN_PASSWORD` | admin      | ano     | –                          | Heslo |
| `PUBLIC_URL`     | admin, web, mail | ne | – (compose: `http://localhost:3000`) | Základní adresa veřejného webu; bez ní admin odkaz na stránku akce neukáže a e-maily budou bez odkazu |
| `SESSION_DAYS`   | admin      | ne      | `30`                       | Jak dlouho platí přihlášení |
| `REVIZOR_PASSWORD` | check    | ano     | –                          | Heslo revizora pro kontrolu vstupu |
| `SITE_TITLE`     | web, admin, mail | ne | `Akce`                     | Název v hlavičce veřejného webu a v e-mailech |
| `FRONTA_PASSWORD` | mail      | ano     | –                          | Heslo k přehledu fronty e-mailů |
| `MAIL_TRANSPORT` | mail       | ne      | `log`                      | `log` = nasucho (nic neodejde, e-mail se jen označí jako odeslaný), `smtp` = posílat |
| `MAIL_FROM`      | mail       | při smtp | –                         | Odesílatel, `Jméno <akce@domena.cz>` nebo jen adresa; musí to být schránka, přes kterou se posílá |
| `SMTP_HOST`, `SMTP_USER`, `SMTP_PASSWORD` | mail | při smtp | – | Přístup ke schránce |
| `SMTP_SECURE`    | mail       | ne      | `tls`                      | `tls` (port 465), `starttls` (587), `none` (jen lokální test) |
| `SMTP_PORT`      | mail       | ne      | podle `SMTP_SECURE`        | |
| `MAIL_REPLY_TO`  | mail       | ne      | –                          | Kam půjdou odpovědi |
| `MAIL_REDIRECT_TO` | mail     | ne      | –                          | Test: vše se odešle jen na tuto adresu (předmět `[pro původní@adresa]`) |
| `REMINDER_HOUR`  | mail       | ne      | `9`                        | Od kolika hodin (pražský čas) den před akcí jdou připomínky |
| `MAIL_SEND_INTERVAL_MS` | mail | ne     | `1000` (smtp)              | Pauza mezi e-maily, ať hromadné zrušení nenarazí na limit schránky |
| `MAIL_RETENTION_DAYS` | mail  | ne      | `180`                      | Po kolika dnech se vyřízené e-maily z fronty mažou |

¹ buď `DATABASE_URL`, nebo `DB_*`; když je nastavená kterákoli `DB_*`, použijí se ony.

### Generátor `.env`

Na <https://chemix.github.io/nahranekodu/> je statická stránka, která proměnné poskládá
a vygeneruje všechna hesla – výstup jde rovnou do `.env` (lokálně, `docker compose`) nebo
do okna „Env proměnné“ Docker aplikace ve VPS Centru. Běží jen v prohlížeči
(`crypto.getRandomValues`, žádné externí zdroje, CSP zakazuje síťové požadavky), nic se
nikam neodesílá. Zdroj je ve větvi `gh-pages` (bez historie kódu), publikuje ji `bin/github`.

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
FRONTA_PASSWORD='dalsi-heslo' PUBLIC_URL=http://localhost:3000 bun src/mailer.ts   # nasucho
```

## Schéma

Vytváří a doplňuje ho `migrate()` v `src/db.ts` při startu každé služby. Je idempotentní
(sloupce a indexy se přidávají jen když chybí, kontrola přes `information_schema`) a data
nemaže.

- `events` – akce: `title`, `slug`, `starts_at` + `has_time` (0 = celodenní), `place`,
  `capacity`, `status` (`planned | confirmed | done | cancelled`), `note` (interní), `is_public`.
  - `slug` (unikátní) – adresa veřejné stránky `/e/:slug`, vzniká z názvu při založení
    (`Webinář: Docker & Bun!` → `webinar-docker-bun`, při shodě `-2`, `-3`…).
    Při přejmenování akce se nemění, takže rozeslané odkazy fungují dál.
  - `is_public` – akce je na veřejném webu a jde se na ni registrovat; nová akce je neveřejná.
- `registrations` – `id, event_id, name, email, code, checked_in_at, created_at`,
  `UNIQUE(event_id, email)`, `UNIQUE(event_id, code)`, smazáním akce zmizí i její registrace
  (`ON DELETE CASCADE`). `code` je náhodný 6místný kód pro vstup, `checked_in_at` čas
  potvrzení příchodu.
- `sessions` – přihlášení; `role` = `admin` (administrace), `revizor` (kontrola vstupu)
  nebo `fronta` (přehled fronty e-mailů).
- `emails` – fronta e-mailů (outbox), viz [Fronta e-mailů](#fronta-e-mailů). Smazáním akce
  nebo registrace historie e-mailů nezmizí (`ON DELETE SET NULL`).

### Čas

Časy akcí (`starts_at`) jsou místní (Europe/Prague) bez zóny. Bun.SQL přepíná každé spojení
do UTC (`time_zone = '+00:00'`), proto se časová razítka (`created_at`, `checked_in_at`,
sessions, fronta e-mailů) ukládají v UTC a `db.ts` je při čtení převádí na místní čas
(`src/time.ts`). Porovnání se začátkem akce („nadcházející“, výběr akcí pro revizora,
připomínky) dostává místní „teď“ z aplikace, nezávisle na nastavení DB serveru.

## Veřejný web (`src/web.ts`)

| Cesta       | Popis |
|-------------|-------|
| `/`         | Nadcházející veřejné akce s počtem volných míst |
| `/e/:slug`  | Detail akce a formulář (jméno, e-mail); `POST` registruje a přesměruje na děkovnou zprávu |

- Registrace běží v transakci: `SELECT … FOR UPDATE` zamkne řádek akce, spočítají se
  registrace a při plné kapacitě se odmítne zprávou „Akce je obsazená“. Souběžné registrace
  na stejnou akci tak kapacitu nepřekročí.
- Po registraci děkovná stránka ukáže **6místný kód pro vstup** (`?ok=1&kod=…`, přežije
  obnovení stránky) a stejný kód přijde v potvrzovacím e-mailu.
- Opakovaný e-mail (bez ohledu na velikost písmen) dostane přátelskou hlášku, ne chybu
  (kód se z bezpečnostních důvodů znovu neukáže, zná ho pořadatel z administrace).
- Na proběhlou, zrušenou nebo neveřejnou akci se registrovat nejde. Zrušená akce v seznamu
  není, její stránka ukáže „Akce je zrušená“. „Nadcházející“ se počítá podle
  pražského času; celodenní akce platí do konce dne.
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

## Fronta e-mailů

Samostatná služba `mail` (`src/mailer.ts`, port 3003) pro vlastní subdoménu, např.
`fronta.nahranekodu.cz`. Fronta je tabulka `emails` v databázi, žádný RabbitMQ ani jiný broker.

**Kdy vzniká e-mail** – vždy ve stejné transakci jako změna, která ho vyvolala (buď obojí, nebo nic):

| Druh | Kdy | Obsah |
|---|---|---|
| Potvrzení registrace | registrace na webu | kód pro vstup, kdy, kde, odkaz na akci |
| Zrušení akce | admin přepne akci na stav **Zrušená** | všem registrovaným; čekající potvrzení a připomínky se zruší |
| Připomínka | den před akcí od `REMINDER_HOUR` (9:00) | kód pro vstup, kdy, kde; jen těm, kdo se registrovali dřív než den před akcí |

- Text (HTML + prostý text, `src/mail-templates.ts`) se vyrenderuje už při zařazení, takže fronta
  ukazuje přesně to, co odešlo. Interní poznámka akce se do e-mailů nedostane.
- Každý e-mail vznikne pro registraci nejvýš jednou (`dedupe_key`), opakované zrušení ani
  restart služby nic nezdvojí. Smazání registrace nebo akce zruší její čekající e-maily.
- Worker si e-mail vezme přes `SELECT … FOR UPDATE SKIP LOCKED` (MariaDB ≥ 10.6 / MySQL ≥ 8),
  označí ho `sending` na 5 minut a po odeslání `sent`. Dočasná chyba (4xx, výpadek) → nový
  pokus za 1, 5, 30, 120 minut, po 5 pokusech `failed`. Trvalá chyba (5xx) → hned `failed`.
  Když služba spadne uprostřed odesílání, e-mail se po 5 minutách vrátí do fronty.
- „Zítra“ a „od 9:00“ se počítá v pražském čase (viz [Čas](#čas)).
- SMTP klient je vlastní (`src/smtp.ts`, bez závislostí): implicitní TLS (465) nebo STARTTLS
  (587), `AUTH PLAIN/LOGIN`, MIME `multipart/alternative` v UTF-8. Certifikát serveru se ověřuje.

| Cesta | Popis |
|---|---|
| `/` | Přihlášení heslem `FRONTA_PASSWORD` (role `fronta`, cookie `fsid`), pak přehled: počty a filtr podle stavu (`?stav=queued…`), obnovuje se každých 15 s |
| `/email/:id` | Detail: stav, pokusy, chyba, náhled HTML (`<iframe sandbox>`) a textová verze |
| `POST /email/:id/znovu` | Chybný e-mail zpět do fronty (zrušený jen když ještě dává smysl) |
| `POST /email/:id/zrusit` | Zruší čekající e-mail |

**Nasucho (výchozí, dev a staging):** `MAIL_TRANSPORT=log` nic neodesílá – worker e-mail projde
stejnou cestou, vypíše ho do logu a označí jako odeslaný se štítkem **nasucho**. Ve frontě je
vidět celý obsah.

**Produkce – SMTP u Váš Hostingu:** ve VPS Centru založ schránku (např. `akce@nahranekodu.cz`)
a nastav:

```sh
MAIL_TRANSPORT=smtp
MAIL_FROM="Moje akce <akce@nahranekodu.cz>"
SMTP_HOST=…            # SMTP server schránky (podle VPS Centra)
SMTP_PORT=465
SMTP_SECURE=tls
SMTP_USER=akce@nahranekodu.cz
SMTP_PASSWORD=…
```

Bez SPF/DKIM záznamů domény skončí e-maily snadno ve spamu – ověř je v DNS. Před ostrým
provozem se hodí `MAIL_REDIRECT_TO=tvoje@adresa` (vše odejde jen tobě).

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
`status` (`planned` | `confirmed` | `done` | `cancelled`; přechod na `cancelled` rozešle e-maily o zrušení), `note`, `is_public` (bool). Chyby vrací
`{ "error": "…" }`.

```sh
curl -c jar.txt -d user=admin -d password=silne-heslo localhost:3001/login
curl -b jar.txt -X POST localhost:3001/api/events -H 'Content-Type: application/json' \
  -d '{"title":"Webinář Docker","starts_at":"2026-12-01T18:00","capacity":100,"is_public":true}'
curl -b jar.txt -X PATCH localhost:3001/api/events/1 -d '{"is_public":false}'
```

## Struktura

```
compose.yaml              služby admin, web, check, mail (jeden image), DB je externí
compose.local.yaml        socket DB hostitele pro vlastní docker (ne pro VPS Centrum)
compose.staging.yaml      lokální staging, porty 3101–3104 (DB přes socket)
Dockerfile                image pro všechny služby (výchozí CMD = admin)
.env.example              vzor proměnných pro compose
src/db.ts                 sdílený přístup k DB, schéma a migrace
src/admin.ts              administrace (Bun.serve, přihlášení, JSON API)
src/web.ts                veřejný web (serverové HTML, registrace)
src/revizor.ts            kontrola vstupu pro revizora (služba check)
src/mailer.ts             fronta e-mailů: worker, připomínky, přehled (služba mail)
src/mail-templates.ts     texty e-mailů (potvrzení, zrušení, připomínka)
src/smtp.ts               minimální SMTP klient (TLS/STARTTLS, MIME)
src/time.ts               místní čas (Europe/Prague) a převody z/do UTC
src/html.ts               sdílené serverové HTML (escapování, stránka) pro web, revizora a frontu
src/throttle.ts           ochrana přihlášení proti hádání hesla (zámek podle IP i celkový)
public/index.html, app.js, style.css, login.html   frontend administrace
public/web.css            styly veřejného webu a kontroly vstupu (vkládají se do stránky)
tests/integration.test.ts integrační test všech služeb (bun test)
bin/deploy                kontroly, testy a push na origin
bin/package_build         zip pro nahrání do VPS Centra (moje-akce.zip)
doc/prezentace.html       prezentace k videu: jak aplikace funguje a jak ji nasadit (←/→, F)
bin/github                publikace na GitHub (main, gh-pages, tagy v*)
```

## Testy a nasazení

```sh
TEST_DB_USER=nahranekodu TEST_DB_PASSWORD=… TEST_DB_SOCKET=/run/mysqld/mysqld.sock bun --no-env-file test tests/
bin/deploy             # kontroly + testy + docker build, po potvrzení push main na origin
bin/deploy --dry-run   # totéž bez pushe (necommitnuté změny jen varují)
```

Integrační test (`tests/integration.test.ts`) založí dočasnou databázi `nahranekodu_ci_*`,
spustí všechny čtyři služby najednou (ověří i souběžnou migraci) a projde je přes HTTP:
přihlášení a validaci v administraci, registraci na webu (kapacita, duplicita, honeypot,
akce, která už začala), frontu e-mailů nasucho, revizora, zrušení akce, připomínky, časy
v pražském čase a SMTP klienta proti falešnému serveru. Databázi na konci smaže.

`bin/deploy` postupně kontroluje:
1. git – větev `main`, čistý pracovní strom, `origin/main` není napřed (jinak `git pull --rebase`);
2. že v gitu nejsou `.env*` (kromě `*.example`), `data/`, `*.db` ani `*.zip`;
3. že jde sestavit každá služba (`bun build`);
4. integrační testy – DB přístup bere z `TEST_DB_*`, jinak z `.env.staging`;
5. Docker image – sestaví se a není v něm `.env`, `data/` ani `tests/` (`--no-docker` přeskočí);
6. ukáže commity a po potvrzení (`--yes` bez ptaní) pushne `main` na `origin`.

Fetch i push jdou jedním SSH spojením, heslo k `origin` se zadává jen jednou.
`git push` bez parametrů míří na GitHub (`remote.pushDefault = github`), nasazení je jen `bin/deploy`.

### GitHub

```sh
bin/github             # ukáže, co se pošle, a po potvrzení pushne na remote github
bin/github --dry-run   # jen kontroly a git push --dry-run
```

Na GitHub jde `main` (kód), `gh-pages` (generátor proměnných prostředí pro GitHub Pages,
samostatná větev bez historie kódu) a tagy `v*` ležící na těchto větvích. Skript odmítne
push, když je na GitHubu něco, co lokálně chybí, když by se měnil už publikovaný tag, nebo
když odesílané commity obsahují `.env*` (kromě `*.example`), `data/`, `*.db` či `*.zip` –
kontroluje i historii, ne jen poslední stav. Push je atomický: buď projde všechno, nebo nic.

## Zálohy

Data (akce, registrace, sessions) jsou v MySQL/MariaDB na serveru a zálohují se spolu
s jeho databázemi. Kontejnery nic neukládají. Ruční záloha a obnova:

```sh
mysqldump -u kalendar -p kalendar > moje-akce.sql
mysql -u kalendar -p kalendar < moje-akce.sql
```

## Lokální staging

Náhled na vývojovém stroji, samostatný compose projekt `nahranekodu-staging` vedle
produkčního `compose.yaml`:

```sh
cp .env.staging.example .env.staging   # vyplň DB a hesla; soubor se necommituje
docker compose -f compose.staging.yaml up -d --build
docker compose -f compose.staging.yaml logs -f
```

| Služba | Port (jen 127.0.0.1) | Adresa za reverzní proxy (příklad) |
|---|---|---|
| web   | 3101 | http://nahranekodu.localhost |
| admin | 3102 | http://admin.nahranekodu.localhost |
| check | 3103 | http://check.nahranekodu.localhost |
| mail  | 3104 | http://fronta.nahranekodu.localhost |

- Bez proxy stačí otevřít přímo `http://localhost:3101` atd.
- Jména `*.localhost` prohlížeče překládají samy na `127.0.0.1`, není třeba upravovat DNS ani
  `/etc/hosts`. Proxy (např. nginx) jen podle `Host` přeposílá na port a posílá
  `X-Forwarded-Proto` (za HTTPS pak cookie dostanou `Secure`):

  ```nginx
  server {
      listen 80;
      server_name admin.nahranekodu.localhost;
      location / {
          proxy_pass http://127.0.0.1:3102;
          proxy_set_header Host $host;
          proxy_set_header X-Forwarded-Proto $scheme;
      }
  }
  ```

  Pro web (3101), check (3103) a frontu (3104) stejně, jen s jiným `server_name` a portem.
- Fronta běží nasucho (`MAIL_TRANSPORT=log` v `.env.staging`), nic se neodesílá.
- DB: MariaDB hostitele přes socket (`/run/mysqld` je připojený do kontejnerů), takže uživateli
  stačí práva `@localhost`, např. `nahranekodu` s právy na `nahranekodu_*` a databází
  `nahranekodu_dev`. Pro jiný test stačí změnit `DB_NAME` v `.env.staging`.

## Provoz jako Docker aplikace ve VPS Centru

Ověřeno 14. 12. 2026 na VPSC3 s Docker Compose (zip, všechny čtyři služby). Celý projekt je
**jedna** Docker aplikace typu compose, ne čtyři.

1. **Databáze** – ve VPS Centru založ MariaDB databázi (uživatel = název databáze) a nastav
   heslo. Nic do ní nenahrávej: tabulky vytvoří `migrate()` při prvním startu služeb.
2. **Aplikace** – nová Docker aplikace, zdroj:
   - **ZIP:** `bin/package_build` vytvoří `moje-akce.zip` (jen `Dockerfile`, `.dockerignore`,
     `compose.yaml`, `src/`, `public/`; nikdy `.env`, `data/` ani `compose.local.yaml`).
   - **Git:** veřejné repo `https://github.com/chemix/nahranekodu`, větev `main`
     (soukromá repa VPS Centrum nepodporuje; tuhle cestu jsem zatím neověřoval).

   VPS Centrum najde `compose.yaml` a sestaví image samo (`build: .`).
3. **Připoj k aplikaci databázi** ve webovém rozhraní. VPS Centrum pak předá `DB_SOCKET`,
   `DB_USER`, `DB_NAME`, `DB_PASSWORD` a socket MariaDB připojí do všech služeb. Svazek
   `/var/run/mysqld` v `compose.yaml` být nesmí – VPS Centrum ho odmítne („volume source …
   resolves outside the application directory“) a aplikace se vůbec nevytvoří; proto je
   jen v `compose.local.yaml` pro vlastní docker. Bez připojené databáze služby jen hlásí
   `Socket … neexistuje` a restartují se.
4. **Env proměnné** (okno „Env proměnné“, zapisuje je do `.env` ve složce aplikace; hesla
   vygeneruje [generátor](https://chemix.github.io/nahranekodu/)). `PORT` ani `COMPOSE_FILE`
   nenastavuj:

   ```sh
   ADMIN_USER=admin
   ADMIN_PASSWORD=…
   REVIZOR_PASSWORD=…
   FRONTA_PASSWORD=…
   PUBLIC_URL=https://akce.nahranekodu.cz   # finální https adresa webu, jde do e-mailů
   SITE_TITLE=Moje akce
   MAIL_TRANSPORT=log                       # nejdřív nasucho, viz krok 7
   ```
5. **Subdomény** – v tabulce Služby namapuj každý port na vlastní subdoménu (jde jen u
   běžící služby): `web:3000` → `akce.`, `admin:3001` → `admin.`, `check:3002` → `check.`,
   `mail:3003` → `mail.` (nebo `fronta.`). Subdoména, na které už je web, se musí výslovně
   nahradit. Certifikát musí pokrývat všechny čtyři (wildcard `*.domena.cz` stačí); před
   přesměrováním DNS jde testovat přes `https://akce.domena.cz.<server>.vas-server.cz`
   (certifikát serveru, prohlížeč varuje).
6. **Ověření** – v logu každé služby má být `… běží na … (DB …@socket /var/run/mysqld/…)`.
   Pak: přihlášení do administrace → nová akce (zveřejnit) → registrace na webu (kód) →
   e-mail ve frontě se štítkem „nasucho“ → revizor potvrdí příchod podle kódu.
7. **E-maily naostro** – ve VPS Centru založ schránku a doplň **najednou**:

   ```sh
   MAIL_TRANSPORT=smtp
   MAIL_FROM="Moje akce <dopis@domena.cz>"   # musí to být ta schránka
   SMTP_HOST=<server>.vas-server.cz
   SMTP_PORT=465
   SMTP_SECURE=tls
   SMTP_USER=dopis@domena.cz
   SMTP_PASSWORD=…
   MAIL_REDIRECT_TO=ja@domena.cz             # na první test, pak smazat
   ```

   `SMTP_USER` bez `SMTP_PASSWORD` služba `mail` nepustí a hned skončí. Ověř SPF a DKIM domény.

**Nová verze:** ZIP – nový `bin/package_build` a Redeploy (soubory ze zipu se přepíšou,
chybějící se nemažou). Git – Redeploy stáhne aktuální stav větve. Env proměnné i data
v databázi zůstanou; změna env proměnných kontejnery znovu vytvoří.

**Jen `Dockerfile` (bez compose):** výchozí `CMD` spouští administraci. Veřejný web, kontrola
vstupu a fronta by byly další aplikace ze stejného kódu s příkazem `bun src/web.ts`,
`bun src/revizor.ts`, `bun src/mailer.ts` (jestli jde příkaz ve VPS Centru přepsat,
jsem neověřoval) – compose je jednodušší.
