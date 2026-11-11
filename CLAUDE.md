# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

"Moje akce" – a single-user overview of events the owner organizes, behind a login. Bun + MySQL/MariaDB, vanilla JS frontend. UI texts, error messages and code comments are in Czech.

## Commands

```sh
DATABASE_URL=mysql://user:pass@127.0.0.1:3306/db ADMIN_USER=… ADMIN_PASSWORD=… bun run src/server.ts
NODE_ENV=production …                         # no per-request page rebuild, minified
bun run scripts/import-sqlite.ts [file] [--dry-run]   # one-off SQLite → MySQL import
```

DB connection: in production the platform passes `DB_HOST`, `DB_USER`, `DB_NAME`, `DB_SOCKET` (optional `DB_PASSWORD`, `DB_PORT`); `connect()` in `db.ts` uses the socket if the file exists, else TCP to `DB_HOST`. Without any `DB_*` it falls back to `DATABASE_URL` (local dev). `ADMIN_USER` and `ADMIN_PASSWORD` are required too; the server exits with a message when config is missing. Bun.SQL treats an empty password as unset and then reads `PASSWORD` etc. from env (also from `.env`) – test "no password" with `bun --no-env-file`. Deploy: `Dockerfile` for a Docker application in VPS Centrum (Váš Hosting), see the README. The container stores nothing. A deploy zip must never contain `.env` or `data/`.

There is no build step, no package.json, no linter and no tests. Verify changes by starting the server and hitting the API with curl, and say explicitly when the UI was not checked in a browser.

**The MariaDB database `kalendar` (credentials in `.env`) and `data/events.db` (old SQLite) hold the owner's real data. Never write to, drop or "reset" them.** The owner usually has their own server running on port 3000. When testing:

- Use a throwaway database and a different port. The `kalendar` user may create `test_*` databases: `CREATE DATABASE test_mojeakce`, run with `DATABASE_URL=mysql://kalendar:…@127.0.0.1:3306/test_mojeakce PORT=3199`, drop it afterwards. Test the import with a scratch SQLite file passed as an argument.
- On this test server there is also a `test` MariaDB user with no password and rights on `test_*`; `test_kalendar` is the shared test DB (see `env.example`), use it via `DB_USER=test DB_NAME=test_kalendar DB_SOCKET=/run/mysqld/mysqld.sock` with `bun --no-env-file`.
- Stop only the process you started, using its PID (`kill $PID`). Never use `pkill -f server.ts` or similar, because that kills the owner's server too.
- The `.env` uses `USER`/`PASSWORD`/`DB`; Bun does not override an existing `USER` from the shell, so build `DATABASE_URL` explicitly.

## Hard constraints (from the original brief)

- **No npm dependencies.** Use only Bun built-ins and browser APIs.
- **All DB access lives in `src/db.ts`** and goes through `Bun.SQL` (created in `connect()` from `DB_*` or `DATABASE_URL`, MySQL/MariaDB) **using tagged template literals only** (nested `sql` fragments are fine, e.g. `EVENT_COLS`). Never build SQL from strings. For dynamic updates, merge the input with the existing row and write every column (see how `PATCH` works below).
- The schema is created at startup with `CREATE TABLE IF NOT EXISTS` in `migrate()` (InnoDB, utf8mb4, INT AUTO_INCREMENT, DATETIME, no DECIMAL). There is no migration system; a new column is added idempotently via an `information_schema` check + `ALTER` (see `has_time`), because `ADD COLUMN IF NOT EXISTS` is MariaDB-only.
- MySQL specifics: no `RETURNING`. After INSERT get the id with `SELECT LAST_INSERT_ID()` **inside `sql.begin()`** (same connection; the pool would otherwise give a different one). Wrap `COUNT(*)` and ids in `Number()`. Use `res.affectedRows` for UPDATE/DELETE.
- Auth: one user from `ADMIN_USER`/`ADMIN_PASSWORD`. Sessions live in the `sessions` table (`id` = SHA-256 of the random cookie token, `expires_at`), cookie `sid` HttpOnly, SameSite=Lax, Secure behind HTTPS (`X-Forwarded-Proto`). Every page and `/api/*` except `/login` and the login page's assets requires a session.

## Architecture

- `src/server.ts` – `Bun.serve()` with `routes`. Pages are **not** HTML imports (those cannot be put behind auth): `pages()` builds `public/index.html` and `public/login.html` with `Bun.build` into memory (rebuilt per request in dev) and serves HTML from `/` and `/login` and bundled CSS/JS from `/assets/*`. Each API handler is wrapped in `handle()`, which checks the session (401) and maps `ValidationError` to 400 and everything else to 500. Errors are returned as `{ error: string }`.
- `validate(body, base?)` is the single place where input is checked and normalized: it trims strings, turns `""` into `null`, checks lengths against `MAX_LEN` (column sizes), capacity is an integer ≥ 0, status is in `STATUSES`, and `starts_at` is a real date in the right format. `PATCH` loads the existing row, passes it as `base` (fields missing from the body fall back to it), and then `updateEvent` overwrites all columns.
- `STATUSES` (`planned | confirmed | done`) is defined in `db.ts` and enforced by a SQL `ENUM` too. The frontend has its own `STATUS_LABELS` and `<option>` lists in `index.html`, and all of these must stay in sync.
- `starts_at` is **local time without a timezone**. The API uses `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM` (what `<input type="datetime-local">` produces); in the DB it is `DATETIME` plus `has_time` (0 = all-day). Reads format it with `DATE_FORMAT` in SQL, because the driver would turn DATETIME into a UTC `Date`. The frontend sorts by plain string comparison.

### Frontend (`public/app.js`)

- `api()` redirects to `/login` on 401. The header has a logout form (`POST /logout`).
- The state is just `events` (from `GET /api/events?status=…`) and `editingId`. `render()` rebuilds both tables from scratch, using the small `el()` DOM helper (no innerHTML).
- The **upcoming/archive split is done client-side** using the browser's local time (`nowKey()` / `sortKey()`). An event with no time counts as upcoming until the end of its day. The split is by date, not by status `done`. The status filter is applied server-side.
- There are two tabs, Nadcházející and Archiv, and the active tab is stored in the URL hash (`#archiv`). `showTab()` toggles `#tab-upcoming` / `#tab-past` and cancels any in-progress inline edit.
- Inline edit swaps a row for `editRow()`: Enter saves (`PATCH`), Esc cancels. Delete uses `confirm()`.
- On mobile (≤720px), tables render as cards through CSS. Every `<td>` needs a `data-label`, which the CSS uses as the visible label. Colors are CSS variables on `:root` with a dark-mode override.
- Theme: by default it follows the system; the header button (`#theme-toggle`) sets `data-theme="light|dark"` on `<html>` and stores it in `localStorage.theme`. An inline script in `<head>` applies it before first paint. The dark variables are therefore listed twice in `style.css` (the media query with `:not([data-theme="light"])`, and `[data-theme="dark"]`), so keep both copies in sync.
