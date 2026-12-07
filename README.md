# Moje akce – generátor proměnných prostředí

Statická stránka pro GitHub Pages (větev `gh-pages`). Vytvoří proměnné pro `.env`
(lokálně, `docker compose`) nebo pro okno „Env proměnné“ Docker aplikace ve VPS Centru
(vas-hosting.cz) a umí vygenerovat všechna hesla. Vše běží jen v prohlížeči:
`crypto.getRandomValues`, žádné externí zdroje, CSP zakazuje síťové požadavky.

Kód aplikace je ve větvi `main`.
