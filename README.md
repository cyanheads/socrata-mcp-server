<div align="center">
  <h1>@cyanheads/socrata-mcp-server</h1>
  <p><b>Search and query government open-data portals (Socrata SODA API) via MCP. STDIO or Streamable HTTP.</b>
  <div>7 Tools • 2 Data Resources • 1 Prompt • 1 Skill</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.8.1-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/socrata-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/%40cyanheads%2Fsocrata-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/socrata-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/socrata-mcp-server/releases/latest/download/socrata-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22socrata-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fsocrata-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

**Public Hosted Server:** [https://socrata.caseyjhand.com/mcp](https://socrata.caseyjhand.com/mcp)

</div>

---

## Overview

Query city, county, state, and federal open-data portals built on Socrata. Discover portals and datasets, inspect column schemas, and run SoQL queries, or SQL over large result sets.

### Tools

| Tool | Description |
|:---|:---|
| `socrata_list_portals` | List known Socrata-powered government open-data portals with domain, organization name, location, and approximate dataset count |
| `socrata_find_datasets` | Search official assets by default across the US Discovery catalog or scope to any US or European portal by domain |
| `socrata_get_dataset` | Fetch full metadata and typed column schema for a dataset by ID — required before writing SoQL queries |
| `socrata_query_dataset` | Execute a SoQL query against any dataset: search, select, where, group, having, order, with DataCanvas spillover |
| `socrata_dataframe_describe` | List registered tables in a DataCanvas session — schema, row count, column names |
| `socrata_dataframe_query` | Run SELECT-only SQL against DataCanvas tables populated by `socrata_query_dataset` |
| `socrata_dataframe_drop` | Drop a DataCanvas canvas, or one table on it — opt-in via `SOCRATA_DATAFRAME_DROP_ENABLED=true` |

### Resources

| Resource | Description |
|:---|:---|
| `socrata://datasets/{domain}/{datasetId}` | Fetch full metadata and column schema for a dataset by stable URI — same payload as `socrata_get_dataset` |
| `socrata://portals` | Full list of known Socrata portals with organization name, location and approximate dataset count |

All resource data is also reachable via tools. Use the corresponding tool for agent workflows — resources are for clients that support URI-addressable data.

### Prompts

| Prompt | Description |
|:---|:---|
| `explore_open_data` | Structured six-step civic data investigation workflow: find portal → discover datasets → inspect schema → query → aggregate → synthesize |

### Agent skill

[`socrata-guide`](skills/socrata-guide/SKILL.md) covers dataset coverage checks, SoQL and DuckDB query syntax, and comparisons across staged tables. It ships with plugin installs, npm, Docker, and the MCPB bundle, and is available over MCP as `skill://socrata-guide/SKILL.md`.

## Capability reference

### `socrata_list_portals` <sub>tool</sub>

- Curated catalog of 61 well-known city, county, state, federal, Canadian, international, and European portals (53 indexed on the US Discovery catalog and 8 on the European catalog) — every member verified live in its Discovery catalog; unlisted portals can still be searched directly by passing their `domain` to `socrata_find_datasets`
- Per-portal dataset counts fetched live from each portal's Discovery catalog (US or EU), cached ~24 hours (`0` means the portal exposes no dataset assets to the catalog; `null` means the count is temporarily unavailable)
- The default call lists all 61 entries. Set `limit` (1–200) and `offset` to page. Search across domains, organizations and locations in any word order, ignoring case and accents. A full organization name takes priority over incidental combinations. Try `NYC`, `LA CA`, `Chicago Illinois` or `Italy`.
- Returns domain (pass to `socrata_find_datasets`), organization name, location, and approximate dataset count; the count includes datasets a portal federates from another Socrata tenant (Austin, Illinois, Mesa, and San Francisco publish through a data hub; Seattle catalogs under a sibling tenant)
- Never fails on an upstream error — a count that cannot be fetched, or that the call's 50-second deadline cuts off, keeps its last known value, or comes back `null` when it has none, and the listing still returns
- Past-the-end notice: an empty page at `offset > 0` names the offset to page below

---

### `socrata_find_datasets` <sub>tool</sub>

- Full-text query across dataset names/descriptions; scope with `domain`, filter by the portal's own `categories`/`tags` (several values of one filter are ORed), restrict `only` to an asset type (datasets, maps, files, calendars, stories)
- Unscoped searches query the US Discovery catalog (`api.us.socrata.com`) only; pass `domain` to discover datasets on European Socrata portals (falls back to `api.eu.socrata.com` when US Discovery answers `Domain not found` 404) or any unlisted portal directly
- Without `domain`, results and totals default to `provenance: "official"`. Pass `provenance: "any"` to include community assets or `"community"` for those alone. A domain-scoped search defaults to `"any"`. Each result reports its provenance when available.
- `categories` and `tags` require `domain`: each portal assigns its own, and without one Discovery matches them against a Socrata-wide taxonomy the results never report. Either without `domain` fails `domain_required` before any request; search across portals with `query`. An empty array or a blank entry reads as unset
- If a category search matches nothing, the notice can list the portal’s category names and counts. Use the spelling shown, including punctuation. Counts cover the portal independently of your other filters.
- Sort by relevance, page views, created date, or updated date; `limit` up to 10,000 with `SOCRATA_CLAMP_LIMITS` on, served 100 per call with a notice naming the offset that continues (the schema maximum is 100 with it off)
- Discovery serves only the first 10,000 matches of a search: `offset` must stay below 10,000, and `totalCount` stops at 10,000 with `totalCountCapped: true` marking that figure a lower bound
- Returns dataset IDs, names, domains, portal page `url` (when valid HTTP/S), tags, creation and update times (`created_at`, `data_updated_at`), `description_may_be_truncated` (`true` for 3,999 or 4,000 characters because a cut can lose trailing whitespace. Call `socrata_get_dataset` for the full text), and `column_names` — the API field names SoQL takes (`cuisine_description`, not the display label `CUISINE DESCRIPTION`), computed-region columns dropped — call `socrata_get_dataset` for typed schema before writing queries
- Each result carries `asset_type` (`dataset`, `filter`, `map`, `chart`, `story`, `href`, …; only `dataset` and `filter` answer `socrata_query_dataset` with rows) and `parent_dataset_ids`, the assets a filter, map, chart, or story is built from (`dfnk-7re6`, Chicago's crimes map → `x2n5-8w5q`); each is absent when the catalog lists none
- Recovery hints on empty results — echoes applied filters and suggests how to broaden (including passing `domain` for European portals on an unscoped miss); a page past the last match says so and names the offset to page below. The notice also covers a `limit` served below the one requested
- `domain` takes a bare hostname; URL forms (`https://data.cdc.gov/`) are reduced to the host. A scoped search covers every dataset the portal publishes, including ones federated from another Socrata tenant, reported under the portal's own domain
- Typed errors: `domain_required` when `categories` or `tags` arrive without `domain`, `result_window_exceeded` when `offset` is 10,000 or more, `rate_limited` (retryable) when the Discovery API returns 429, `retry_deadline_exceeded` (retryable) when the call passes its 50-second deadline, `unknown_domain` when neither the US nor European Discovery catalog indexes the domain, `invalid_domain` when the domain is not a hostname

---

### `socrata_get_dataset` <sub>tool</sub>

- Returns field names, Socrata data types, descriptions, row count (with `row_count_source` provenance), licensing, canonical portal page `url`, and `asset_type` (`dataset`, `filter`, `map`, …) when available; only `dataset` and `filter` answer `socrata_query_dataset` with rows
- Check `row_label` for what a row represents and `row_identifier` for the API field the publisher chose as its key. Either may be absent. `provenance` and `created_at` describe the asset’s origin and creation time when available.
- `attachments` links to data dictionaries and other supporting files in portal order. Each entry has a download `url` and a `name` when supplied. A hosted file asset’s own download remains in `file`.
- Exposes `view_query` on filtered views when the portal publishes the saved SoQL query (`queryString`), `file` download metadata (`url`, `name`, `mime_type`, `size_bytes`) on hosted file assets, and deduplicated HTTP(S) `external_urls` on `href` / `federated_href` link assets
- `dataset_id` is always the ID requested; when it is an alias the portal answers with another dataset's record, `canonical_dataset_id` names that record's ID, and the columns are still the ones the requested ID's rows carry
- The portal may supply `attribution`, `attribution_link` and `custom_metadata`. The last keeps the portal's own groups and labels for details such as coverage, update frequency and suggested citation. Check the observations themselves before treating a period as complete
- Match WHERE literals to `data_type`. Use a bare number (`year=2023`), single-quoted text (`year='2023'`) or a quoted ISO date for `calendar_date` / `floating_timestamp` (`inspection_date >= '2026-10-01'`)
- Excludes computed region columns (`:@computed_region_*`) to reduce noise; includes per-column non-null counts when available
- Dataset IDs are portal-scoped — pass the `domain` from the same `socrata_find_datasets` result; URL-form domains are reduced to the host. `dataset_id` takes either letter case and is sent lowercased; a malformed ID fails argument validation before any request
- Typed errors: `not_found` (no such dataset on the domain queried — the message names the ID and domain, and the recovery names the portal that holds the ID when the US or European Discovery catalog knows it), `unknown_domain` (the domain is not serving the Socrata API — it does not resolve, is not a Socrata portal, or redirects elsewhere; fails on the first attempt), `invalid_domain` (not a hostname), `rate_limited` (retryable; honors the upstream `Retry-After`), `retry_deadline_exceeded` (retryable; the call passed its 50-second deadline)
- Always call before writing a `socrata_query_dataset` WHERE clause

---

### `socrata_query_dataset` <sub>tool</sub>

- `search` for quick full-text lookup (`$q`), or combine `select`/`where`/`group`/`having`/`order` for full analytical control — clauses reference columns by API field name (`field_name` from `socrata_get_dataset`), never the display label; operators `=`, `!=`, `>`, `<`, `LIKE`, `IN(...)`, `BETWEEN`, `IS NULL`, `starts_with()`, `contains()`, `caseless_eq()`, `caseless_contains()`, `AND`, `OR`, `NOT`. Text filters with `=` and `contains()` are case-sensitive — use `caseless_eq(col, 'value')` or `caseless_contains(col, 'value')` for case-insensitive matches
- `search` matches tokens and can also match numeric values. Case and some word endings can vary, but prefixes, accents and other inflections can change results. For part of a word, replace `search` with a text filter such as `where: "caseless_contains(dba_name, 'mcdon')"`. Try accented spellings separately.
- Aggregation via `count(*)`, `sum()`, `avg()`, `min()`, `max()` with `group`/`having`
- `not_tabular` identifies assets without queryable rows: SODA refuses row access (stories, measures, files, external links), or answers with no fields (maps, charts, calendars, visualizations), which fails before any recount or staging. Recovery names any parent tables (`a7mk-8suc is a map built on t6tk-mr48; query that dataset_id on data.nj.gov.`, `9hpx-asd8 is a story built on e52k-ymww; query that dataset_id on data.ny.gov.`), with `dataset_id`, `asset_type`, and `parent_dataset_ids` in the error data, and for `file`, `href`, `federated_href`, and `story` assets directs callers to `socrata_get_dataset` for the portal page URL and any file download or external links; without a listed parent, it also suggests searching with `only: "datasets"`. `query_rejected` identifies a gateway refusal of query clauses when a bare row request succeeds; simplify the query and use SoQL `case(condition, value, true, fallback)` for conditional aggregates.
- `limit` up to 50,000 with `SOCRATA_CLAMP_LIMITS` on, but one call returns at most 5,000 rows: a larger `limit` is served as 5,000, with a notice naming the offset that continues when more rows match (off, the schema maximum is 5,000). Page with `offset` using one unique `order` (`:id` for plain rows where available, all grouping expressions for grouped queries such as `n DESC, col`, or all distinct projected values for `SELECT DISTINCT`; restart at `offset: 0` when adding or changing `order` — live updates can still shift pages)
- `total_count` counts matching rows, groups or distinct values in the same units as the page. A short, nonempty wider read gives the total directly. Otherwise a full page or an empty page past offset zero triggers a recount bounded to 15 seconds. The total is omitted when it does not exceed `row_count` or cannot be established. `truncated` means more rows match or the page filled without a known total.
- Zero-row notices are clause-aware at `offset: 0` (echoing active `where`, `search`, and `having` filters, and flagging `=`/`contains()` case sensitivity when `where` is active); an empty page at `offset > 0` gets a past-the-end notice naming the match size, or a may-be-past-the-end notice when the count failed
- `assembled_query` echoes the served page. If an ordered, grouped or `DISTINCT` page below 5,000 rows is still waiting for headers after five seconds, the server can try a 5,000-row read within the same deadline and return just the requested page. SODA 2.1 returns numbers as strings and can return nested objects for geo and location columns.
- When the server has a canvas and more rows match past the page, up to 50,000 matching rows by default starting at `offset` spill to a DataCanvas table whatever the `limit` (`canvas_id`, `table_name`, `canvas_row_count`, `canvas_offset`) — pass `offset: 0` to stage from the start, list its columns with `socrata_dataframe_describe`, then run SQL with `socrata_dataframe_query`. A small `limit` (e.g. 10) stages a large match without a large inline page.
- `stage_limit` (1–300,000) sets the requested copy size. For requests above 50,000, the page’s column count determines the effective `canvas_stage_limit`. Six columns allow 300,000 rows, seven allow 285,714, and 40 or more allow 50,000. An unknown width also limits the copy to 50,000. Check `canvas_row_count` and `canvas_offset` against `total_count` before reporting a population statistic.
- Staging strips only `:@computed_region_*` (keeping selected system columns like `:id`/`:updated_at` as `_id`/`_updated_at`) and deterministically renames reserved, catalog-blocked, overly long, non-identifier, or colliding column names (`group` → `group_`, `pg_tables` → `pg_tables_`), reported in `canvas_renamed_columns`. Field metadata determines collision order. Without metadata, names are stable for the same observed keys. When SODA omits type headers on an unprojected spill, the server falls back once to `/api/views/<id>.json` (skipped on projections); unresolved or non-numeric columns stay `VARCHAR` with a `TRY_CAST(col AS DOUBLE)` notice. Staging is one SODA request; if it fails or runs out of time the call still returns its inline rows, with no `canvas_id` and a notice saying nothing was staged
- `stage: false` returns the page alone: no staging request and no canvas, with the rows, counts, and paging notice a server without a canvas returns. A `canvas_id` or `table_name` sent with it goes unused, and the notice names it. On a server without a canvas, `stage` changes nothing
- `table_name` names the staged table (default derived from `dataset_id`, e.g. `ijzp_q8t2_rows`). Spilling under a name the canvas already holds replaces that table, and the notice reports the replacement; pass a distinct `table_name` with the same `canvas_id` to keep several filtered extracts of one dataset side by side. When a named call stages nothing because the whole match fits the page, or the server has no canvas, the notice says so; a `limit` below the page's row count stages a match that fits
- Use an extract name such as `crimes_2024`. If the canvas SQL gate blocks the name as a system catalog reference (e.g. `pg_tables`), the call skips staging, keeps the page and gives a rename hint in `notice`
- Every request of a call shares one 50-second deadline, retries and backoffs included
- Typed errors: `not_tabular`, `query_rejected`, `not_found` (names the ID, the domain queried, and the portal holding the ID when known), `unknown_domain`, `invalid_domain`, `soql_error` (bad SoQL, unknown column or function, type mismatch, or grouping/aggregate-context error — carries the upstream `socrataCode` and, when upstream names it, the offending `column`; on a type mismatch or named unknown column, one bare `$limit=0` row request — falling back once to `/api/views/<id>.json` if headerless — adds `referenced_columns` or `similar_columns`; recovery hints match the code: API field names, doubled apostrophes `'WENDY''S'`, and omitting `SELECT`/`WHERE`/`GROUP BY`/`HAVING`/`ORDER BY` keywords for a parse error; similar field names or quoting for an unknown identifier; type-specific quoting and casts for a type mismatch; the SoQL function list for an unknown function; `group` rules for `column-not-in-group-bys`; and moving aggregate filters from `where` to `having` for `aggregate-in-ungrouped-context`), `rate_limited` (retryable; honors the upstream `Retry-After`), `retry_deadline_exceeded` (retryable; the call passed its 50-second deadline)

---

### `socrata_dataframe_describe` <sub>tool</sub>

- Requires `canvas_id` from a prior `socrata_query_dataset` spill — canvases cannot be enumerated, so omitting it fails with `canvas_id_required` rather than listing tables
- Shows table name, row count, and DuckDB column types for each registered table (SODA `number` → `DOUBLE` when type metadata is available and all non-null values parse as finite numbers; unresolved or non-numeric columns stay `VARCHAR`)
- Typed errors: `canvas_id_required`, `canvas_not_found` (expired or unknown token — re-run `socrata_query_dataset` to stage a fresh canvas)

---

### `socrata_dataframe_query` <sub>tool</sub>

- SELECT-only SQL against a `canvas_id` table staged by `socrata_query_dataset`; DDL, DML, file references, file-reading functions, engine-setting functions (`current_schema`, `current_setting`), and any name spelled like a DuckDB metadata view (`pg_type`, `duckdb_tables`, `sqlite_master`), even as a column alias or CTE name, are rejected. Use direct table references instead of `query_table`; `query()` accepts only a single SQL string literal. A staged SODA column named `current_schema` is renamed (e.g. `current_schema_`, listed in `canvas_renamed_columns`) so it queries unquoted.
- Spilled columns are typed from SODA response headers (or `/api/views/<id>.json` on headerless unprojected spills): `number` columns (aggregate aliases included) are `DOUBLE` when type metadata is available and all non-null values parse as finite numbers, so numeric comparisons work without a cast (`year > 2020`, `amount < 500`); text, timestamp, and unresolved or non-numeric columns stay `VARCHAR` — cast numbers with `TRY_CAST(col AS DOUBLE)` and compare times with `CAST(date AS TIMESTAMP)`
- `limit` up to 50,000 with `SOCRATA_CLAMP_LIMITS` on (default 1000), but one call returns at most 10,000 rows: a larger `limit` is served as 10,000. When more rows match, the notice gives the paging recipe — `ORDER BY` a unique column with `LIMIT`/`OFFSET` in the SQL. With the switch off, the schema maximum is 10,000
- `content[]` shows the `**SQL:**` echo as a code span, or as a fenced `sql` block when the SQL spans lines; `structuredContent` carries it unchanged
- Typed errors: `canvas_disabled` (`CANVAS_PROVIDER_TYPE=none`), `canvas_not_found`, `table_not_found`, `sql_rejected` (non-SELECT, a file or system catalog reference — a column alias or CTE named like a metadata view counts — or a denied function or operator), `invalid_sql` (a syntax error or an unknown column or function), `sql_execution_error` (a SELECT that fails on the staged rows, such as a failed `CAST`)
- Works out of the box — DuckDB ships as a regular dependency and is enabled by default; `CANVAS_PROVIDER_TYPE=none` disables it

---

### `socrata_dataframe_drop` <sub>tool</sub>

- Opt-in: omitted from the tool list until `SOCRATA_DATAFRAME_DROP_ENABLED=true`; also needs `CANVAS_PROVIDER_TYPE=duckdb`
- Without `table_name`, drops the whole canvas — its `canvas_id` stops resolving for `socrata_dataframe_describe` and `socrata_dataframe_query`. With `table_name`, drops that one table and leaves the canvas and its other tables in place
- Reports the dropped tables with their row counts and the tables still on the canvas
- Deletes only the staged copy — `socrata_query_dataset` can stage the data again
- Typed errors: `canvas_disabled` (`CANVAS_PROVIDER_TYPE=none`), `canvas_not_found` (unknown, expired, or already dropped), `table_not_found` (carries the canvas's `availableTables`)

---

### `socrata://datasets/{domain}/{datasetId}` <sub>resource</sub>

- Returns the same payload as `socrata_get_dataset`, including typed columns, descriptions, row count, licensing, `url`, `view_query`, `file`, `attachments`, `row_label`, `row_identifier`, `created_at`, `provenance`, `external_urls`, and any publisher metadata
- `domain` and `datasetId` come from `socrata_find_datasets`; `datasetId` must match the four-by-four pattern (e.g. `kzjm-xkqj`), in either letter case, and is fetched lowercased
- Fails params validation on a malformed ID, and not-found when the dataset doesn't exist on the domain (naming the portal that holds the ID when the US or European Discovery catalog knows it)

---

### `socrata://portals` <sub>resource</sub>

- One read returns all 61 curated portals (53 indexed in the US catalog and 8 in the European catalog). For filtered or paged results, use `socrata_list_portals`.
- Returns domain, organization name, location, and approximate dataset count from each portal's Discovery catalog (`0` = no dataset assets, `null` = temporarily unavailable; a count the 50-second call deadline cuts off keeps its last known value, or is `null` when it has none), cached ~24 hours
- Pass `domain` to `socrata_find_datasets` to scope a search to one portal; unlisted portals can also be searched directly by `domain`

---

### `explore_open_data` <sub>prompt</sub>

- Arguments: `topic` required; `portal` and `geography` optional to skip discovery or scope WHERE clauses
- Returns one user message walking a six-step workflow: find portal → discover datasets → inspect schema → query → aggregate → synthesize

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Socrata-specific:

- Full Socrata SODA 2.1 API integration — SoQL query builder with select, where, group, having, order, search, limit, offset
- Discovery API for cross-portal dataset search and per-portal dataset counts (curated 61-portal US + European catalog, counts cached ~24h; domain-scoped `api.eu.socrata.com` fallback)
- App token support (`SOCRATA_APP_TOKEN`) for higher per-IP rate limits
- Configurable default portal domain via `SOCRATA_DEFAULT_DOMAIN`
- DataCanvas spillover (DuckDB, bundled) — large query results register as SQL tables for analytical queries

Agent-friendly output:

- Assembled SoQL string echoed in every `socrata_query_dataset` response so agents can learn and refine syntax
- Recovery hints on empty results — echoes applied filters with specific suggestions for broadening
- Truncation disclosure — `truncated`/`shown`/`cap` fields when more rows match past the page, with guidance to page or raise the limit, naming the staged table and both dataframe tools when the result spilled
- Typed error reasons across every tool (`domain_required`, `not_found`, `not_tabular`, `query_rejected`, `unknown_domain`, `invalid_domain`, `soql_error`, `rate_limited`, `retry_deadline_exceeded`, `result_window_exceeded`, `canvas_id_required`, `canvas_not_found`, `table_not_found`, `sql_rejected`, `invalid_sql`, `sql_execution_error`, `canvas_disabled`) with actionable recovery text

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http socrata-mcp-server https://socrata.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add socrata-mcp-server -- npx -y @cyanheads/socrata-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "socrata-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/socrata-mcp-server"]
    }
  }
}
```

An optional `SOCRATA_APP_TOKEN` from a [Socrata portal](https://data.seattle.gov) raises rate limits. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

The server reads Socrata settings from `src/config/server-config.ts` at startup. The framework handles transport, storage and telemetry settings.

| Variable | Description | Default |
|:---|:---|:---|
| `SOCRATA_APP_TOKEN` | Socrata app token (X-App-Token header). Without a token, requests share a throttled pool per source IP. | — |
| `SOCRATA_DEFAULT_DOMAIN` | Default domain for `socrata_get_dataset` and `socrata_query_dataset`. | `data.seattle.gov` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | Port for HTTP server. | `3010` |
| `MCP_SESSION_MODE` | Session handling: `stateful`, `stateless`, or `auto` (schema default `auto` resolves to stateful). This server sets it explicitly to stateless. | `stateless` |
| `MCP_AUTH_MODE` | Auth mode: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (RFC 5424): `debug`, `info`, `notice`, `warning`, `error`. | `info` |
| `SOCRATA_CLAMP_LIMITS` | Serve a `limit` above a tool's per-call cap at the cap with a notice naming the offset that continues; `false` rejects it and restores each cap as the schema maximum. | `true` |
| `CANVAS_PROVIDER_TYPE` | DataCanvas spillover for large result sets; `none` disables it. DuckDB ships with the server — no additional install required. | `duckdb` |
| `SOCRATA_DATAFRAME_DROP_ENABLED` | Set to `true` to enable `socrata_dataframe_drop`. Off, the tool is omitted from the tool list. | `false` |
| `LOGS_DIR` | Directory for log files (Node.js only). | `<project-root>/logs` |
| `STORAGE_PROVIDER_TYPE` | Storage backend: `in-memory`, `filesystem`, `supabase`, `cloudflare-kv/r2/d1`. | `in-memory` |
| `OTEL_ENABLED` | Enable [OpenTelemetry instrumentation](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | Set to `true` to opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result (key-name redaction only). | `false` |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Set `MCP_USAGE_REPORTING=true` to opt in. The values `1`, `yes`, `on`, `y` and `enabled` also opt in, regardless of case.

`DO_NOT_TRACK=1` overrides an opt-in. Any value other than `0`, `false`, `no` or `off` disables reports after trimming whitespace and ignoring case. The framework treats blank values and unresolved placeholders such as `${DO_NOT_TRACK}` as unset.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

Requires [Bun v1.5.0+](https://bun.sh/) or Node.js v24+.

```sh
git clone https://github.com/cyanheads/socrata-mcp-server.git
cd socrata-mcp-server
bun install
cp .env.example .env
# Set SOCRATA_APP_TOKEN in .env if you have one.
```

### Local development

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security audit
  bun run test       # Vitest test suite
  ```

### Docker

```sh
docker build -t socrata-mcp-server .
docker run --rm -e MCP_TRANSPORT_TYPE=http -p 3010:3010 socrata-mcp-server
```

The Dockerfile defaults to HTTP transport, stateless session mode, and logs to `/var/log/socrata-mcp-server`. OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point — registers tools, resources, prompts, and inits the Socrata service. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`). Seven tools covering portal listing, dataset search, schema fetch, SoQL query, and DataCanvas SQL and cleanup. |
| `src/mcp-server/resources` | Resource definitions (`*.resource.ts`). Dataset metadata and portal catalog resources. |
| `src/mcp-server/prompts` | Prompt definitions (`*.prompt.ts`). Civic data investigation workflow prompt. |
| `src/services/socrata` | Socrata service layer — SODA 2.1 API client, Discovery API, query builder, type normalization. |
| `skills/` | Published guide for agents investigating civic data with the server. |
| `tests/` | Unit and integration tests mirroring `src/`. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Call `socrata_get_dataset` before writing WHERE clauses — `field_name` is what SoQL references and column `data_type` determines quoting
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
