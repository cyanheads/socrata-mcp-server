---
name: socrata-mcp-server
status: designed
priority: high
difficulty: medium
category: civic-data
api_docs: https://dev.socrata.com/docs/endpoints
---

# Socrata MCP Server — Design

## MCP Surface

### Tools

| Name | Description | Key Inputs | Annotations |
|:-----|:------------|:-----------|:------------|
| `socrata_find_datasets` | Cross-portal dataset discovery via the Socrata Discovery API. Searches across the US Discovery catalog or scopes to any US or European portal by domain. Returns dataset IDs, names, column API field names, domains, provenance, and creation and update timestamps. Use `socrata_get_dataset` to get the full column schema before querying. | `query`, `domain`, `provenance`, `categories`, `tags`, `only`, `order`, `limit`, `offset` | `readOnlyHint`, `openWorldHint` |
| `socrata_get_dataset` | Fetch full metadata and column schema for a dataset by ID. Returns field names, data types, descriptions, row count, and licensing. | `domain`, `dataset_id` | `readOnlyHint`, `openWorldHint` |
| `socrata_query_dataset` | Execute a SoQL query against any dataset on any Socrata portal. Convenience `search` param for full-text; structured `select`, `where`, `group`, `having`, `order` for full control. Returns rows plus the assembled SoQL string. Clauses reference columns by API field name. Use bare numbers, single-quoted text and quoted ISO dates in `where`. | `domain`, `dataset_id`, `search`, `select`, `where`, `group`, `having`, `order`, `limit`, `offset`, `canvas_id`, `table_name`, `stage`, `stage_limit` | `readOnlyHint`, `openWorldHint` |
| `socrata_list_portals` | List known Socrata-powered portals with their domain, organization, location, and dataset count. Backed by a curated portal list with live Discovery counts. | `query`, `limit`, `offset` | `readOnlyHint`, `openWorldHint` |
| `socrata_dataframe_query` | Run SQL against a previously registered DataCanvas table. Use after `socrata_query_dataset` spills a large result set to canvas. | `canvas_id`, `sql`, `limit` | `readOnlyHint`, `openWorldHint: false` |
| `socrata_dataframe_describe` | List registered tables in a DataCanvas — schema, row count, column names. Shows what datasets are available for SQL queries. | `canvas_id` | `readOnlyHint`, `openWorldHint: false` |
| `socrata_dataframe_drop` | Remove a canvas or one staged table when `SOCRATA_DATAFRAME_DROP_ENABLED=true`. | `canvas_id`, `table_name` | `readOnlyHint: false`, `destructiveHint`, `openWorldHint: false` |

### Resources

| URI Template | Description | Pagination |
|:-------------|:------------|:-----------|
| `socrata://datasets/{domain}/{datasetId}` | Dataset metadata and column schema, addressable by stable URI. Same payload as `socrata_get_dataset`. | No |
| `socrata://portals` | Portal domains, organizations, locations and dataset counts. | All curated entries in one read |

### Prompts

| Name | Description | Args |
|:-----|:------------|:-----|
| `explore_open_data` | Structured workflow for investigating a civic data question. Guides: discover relevant datasets on the right portal, inspect schemas, query for baseline data, group/aggregate for trends, synthesize findings with data-freshness caveats. | `topic`, `portal` (optional), `geography` (optional) |

---

## Overview

Wraps the [Socrata SODA API](https://dev.socrata.com/) to expose any of 200+ government open-data portals to LLMs. Portals share a common API surface (SODA 2.1 + the Discovery API), so one server covers city, county, state, and federal datasets — Seattle, Chicago, New York, the CDC, and more.

Core challenge: 10K+ datasets with heterogeneous schemas, spread across independent portals. The server provides a discovery-first workflow — find the portal and dataset, inspect the schema, then query — rather than hardcoding knowledge about any specific dataset.

Target users: civic developers, journalists, researchers, urban planners, and any agent needing government data.

**Auth**: SODA 2.1 is fully public. An optional app token (`X-App-Token` header) raises rate limits. SODA 3.0 requires mandatory auth; design targets SODA 2.1 exclusively.

---

## Requirements

- All portal access is read-only. The opt-in `socrata_dataframe_drop` tool deletes only staged data.
- `socrata_get_dataset` and `socrata_query_dataset` default to `SOCRATA_DEFAULT_DOMAIN` (`data.seattle.gov`). The service normalizes every domain to a bare lowercase hostname before building a URL (URL forms like `https://data.cdc.gov/browse` reduce to `data.cdc.gov`); a value that is still not a hostname fails as `invalid_domain` before any request
- `socrata_find_datasets` searches official assets in the US Discovery catalog by default. A `domain` scopes Discovery to one portal, includes community assets by default and enables European catalog fallback.
- Schema inspection: column names, types, descriptions before querying
- SoQL: convenience `search` shortcut + full structured-parameter escape hatch (`select`, `where`, `group`, etc.)
- Pagination: `limit`/`offset` for all list operations; DataCanvas spillover for large query results
- No API key required for SODA 2.1; optional `SOCRATA_APP_TOKEN` for higher rate limits
- SODA 2.1 returns numbers and dates as strings. The schema carries their types.

---

## Services

| Service | Wraps | Used By |
|:--------|:------|:--------|
| `SocrataService` | SODA 2.1, views and Discovery APIs | Portal listing, discovery, metadata and row queries |

---

## Config

| Env Var | Required | Default | Description |
|:--------|:---------|:--------|:------------|
| `SOCRATA_APP_TOKEN` | No | — | Socrata app token. Free to register at any portal. Without token, requests draw from a shared throttled pool per source IP. |
| `SOCRATA_DEFAULT_DOMAIN` | No | `data.seattle.gov` | Default domain for `socrata_get_dataset` and `socrata_query_dataset`. |
| `SOCRATA_CLAMP_LIMITS` | No | `true` | Serve a `limit` above a tool's per-call cap at the cap, with a notice naming the offset that continues. `false` rejects it and restores each cap as the schema maximum. |
| `CANVAS_PROVIDER_TYPE` | No | `duckdb` | DataCanvas spillover for large query results; `none` disables it. `@duckdb/node-api` ships as a regular dependency, so no extra install is needed. |

---

## Implementation Order

1. Config (`server-config.ts`) — `SOCRATA_APP_TOKEN`, `SOCRATA_DEFAULT_DOMAIN`
2. `SocrataService` — Discovery API client, views client, SODA query client, retry/backoff layer
3. `socrata_find_datasets` tool
4. `socrata_get_dataset` tool
5. `socrata_query_dataset` tool (with DataCanvas spillover when enabled)
6. `socrata_list_portals` tool
7. `socrata_dataframe_query` and `socrata_dataframe_describe` tools (with a DataCanvas)
8. Resources: `socrata://datasets/{domain}/{datasetId}` and `socrata://portals`
9. `explore_open_data` prompt

Each step is independently testable.

---

## Domain Mapping

### Nouns × Operations → API Endpoints

| Noun | Operations | API |
|:-----|:-----------|:----|
| Portal | list | Static `KNOWN_PORTALS` (`KNOWN_PORTAL_COUNT = 61`: 53 indexed by US Discovery and 8 by EU Discovery; Discovery has no `/domains` endpoint) + live `GET https://api.{us,eu}.socrata.com/api/catalog/v1?domains=...&search_context=...&only=dataset&limit=0` per-portal counts |
| Dataset (cross-portal) | search/discover | `GET https://api.us.socrata.com/api/catalog/v1?q=...&domains=...` (with `api.eu.socrata.com` fallback when `domain` is supplied and US returns `Domain not found` 404) |
| Dataset (per-portal) | list by category/tag | Discovery with `domains`, `search_context` and repeated `categories` or `tags` |
| Dataset schema | get | `GET https://{domain}/api/views/{datasetId}.json` |
| Dataset rows | query | `GET https://{domain}/resource/{datasetId}.json?$select=...&$where=...` |
| Dataset rows | recount | `GET https://{domain}/resource/{datasetId}.json` with `$query=SELECT … \|> SELECT count(*) AS n` |

---

## Tool Detail

### `socrata_find_datasets`

**Input schema:**

| Field | Type | Description |
|:------|:-----|:------------|
| `query` | `string?` | Full-text search across dataset names and descriptions. |
| `domain` | `string?` | Scope to a single portal by bare hostname (e.g., `data.seattle.gov`, `opendata.rdw.nl`); URL forms are reduced to the host. Omit to search the US Discovery catalog; pass `domain` to discover datasets on European Socrata portals (or any unlisted portal directly). Required with `categories` or `tags`. |
| `categories` | `string[]?` | Filter by the portal's own categories (e.g., `["Public Safety", "Transportation"]`). Requires `domain`. Multiple values are ORed; an empty array or a blank entry reads as unset. |
| `tags` | `string[]?` | Filter by the portal's own tags (e.g., `["covid19", "permits"]`). Requires `domain`. Multiple values are ORed; an empty array or a blank entry reads as unset (Discovery ignores an empty `tags=`). |
| `only` | `enum("datasets","maps","files","calendars","stories")?` | Filter by asset type. Default: all. Usually `datasets` is what you want. |
| `provenance` | `enum("official","community","any")?` | Defaults to `official` without a domain and `any` with one. Applied by Discovery before paging and counting. |
| `order` | `enum("relevance","page_views_total","created_at","updated_at")?` | Sort order for results. Default: `relevance`. Use `updated_at` to surface recently-refreshed datasets. |
| `limit` | `number?` | Results to return. Default 10. Max 10,000 with `SOCRATA_CLAMP_LIMITS` on, but one call returns at most 100: a larger value is served as 100, with a notice naming the offset that continues. With the switch off the schema maximum is 100. |
| `offset` | `number?` | Pagination offset, below 10,000: Discovery serves only the first 10,000 matches of a search. |

**Output:** `{ results: [{ dataset_id, domain, url?, name, asset_type?, provenance?, created_at?, parent_dataset_ids?, description?, description_may_be_truncated?, category?, tags, column_names, license?, data_updated_at?, view_count? }] }`, with `totalCount`, `totalCountCapped?`, `effectiveQuery?`, and `notice?` as enrichment. `url` carries Discovery's `permalink` when it passes `validHttpUrl`. `description_may_be_truncated` is `true` when the raw Discovery description is 3,999 or 4,000 characters long (a trailing space can disappear at the cut) and absent otherwise. `content[]` notes that `socrata_get_dataset` returns the full text. `totalCountCapped` is `true` when `totalCount` reached Discovery's 10,000-match count ceiling, which makes it a lower bound. The `notice` covers an empty result (filters echoed, and only the levers the call can pull: omitting `domain` only when one was sent, together with the category and tag filters that need it, plus noting on unscoped misses that unscoped searches cover the US catalog only and `domain` reaches European portals), an `offset` past the last match (the offset to page below), and a `limit` served below the one requested when that withheld matches (the per-call cap, where paging continues, or that the page ends at match 10,000 and the search must narrow).

Discovery supplies `resource.createdAt` and `resource.provenance`. An unscoped search with no explicit provenance explains how to include community results. `any` omits the filter, as do ID lookups and portal counts. When a scoped category search has zero matches, one optional `domain_categories` request uses the same catalog and domain scope. If a submitted name differs from all returned names ignoring case, show the returned categories and their portal-wide counts. The lookup never runs solely because an offset passed the last result.

`dataset_id` and `domain` are the chaining IDs for `socrata_get_dataset` and `socrata_query_dataset`. `column_names` carries the Discovery API's `resource.columns_field_name` — the API field names SoQL takes (`cuisine_description`), not the display labels in `columns_name` (`CUISINE DESCRIPTION`) — with `:@computed_region_*` entries dropped to match `socrata_get_dataset`. Discovery can also list subcolumns the row endpoint drops from a `select` without an error: for `t6tk-mr48` on data.nj.gov it lists `geocoded_column_address`, and `$select=lic_id, geocoded_column_address` answers HTTP 200 with `X-SODA2-Fields: ["lic_id"]` (2026-11-08). A result without `columns_field_name` yields `[]`; labels are never a fallback. No type information — call `socrata_get_dataset` for the typed column schema before writing queries.

`asset_type` is Discovery's `resource.type` (`dataset`, `filter`, `map`, `chart`, `calendar`, `visualization`, `measure`, `story`, `href`, `federated_href`, `file`); only `dataset` and `filter` answer `socrata_query_dataset` with rows — `story`, `measure`, `href`, `federated_href`, and `file` answer the row endpoint with the non-tabular 403, and `map`, `chart`, `calendar`, and `visualization` with no fields (live, 2026-11-03). `parent_dataset_ids` is `resource.parent_fxf`, in its order: the table a filter, map, chart, or calendar reads, or every asset a story embeds (up to 21 sampled), on the child's own domain; not every parent is public. Entries that are not four-by-four IDs are dropped. Each field is omitted when the record lacks it or the list is empty (datasets, hrefs, federated hrefs, and files carry `[]`). `content[]` adds `**Type:**` to the ID line and a `**Built on:**` line listing every parent.

**Errors:**

| Reason | Code | When | Recovery |
|:-------|:-----|:-----|:---------|
| `domain_required` | `ValidationError` | `categories` or `tags` with a non-blank entry, without `domain`: both match one portal's own vocabulary, and without `search_context` Discovery matches them against Socrata's global `classification.categories` / `classification.tags`, which results do not report. Checked before any request | Pass `domain`, or drop `categories` and `tags` and use `query` for a cross-portal keyword search |
| `result_window_exceeded` | `ValidationError` | `offset` is 10,000 or more: Discovery serves only the first 10,000 matches of a search (it answers HTTP 400 when `offset + limit` passes that). Checked before any request | Narrow the search with `domain`, `query`, or `only`, or with `categories` or `tags` alongside `domain`, then page with an offset below 10,000 |
| `rate_limited` | `ServiceUnavailable` | Discovery API returned 429 | Retry after a short delay; add `SOCRATA_APP_TOKEN` for higher limits |
| `retry_deadline_exceeded` | `Timeout` | Discovery did not answer within the call's 50-second deadline (see [Upstream timing](#upstream-timing)) | Retry with a narrower search: `domain`, `categories` or `tags` alongside `domain`, or a more specific `query` |
| `unknown_domain` | `NotFound` | Neither the US nor European Discovery catalog indexes the domain (`{"error":"Domain not found: …"}` 404; domain-scoped search tries EU Discovery once after US returns this 404) | Pass a bare portal hostname, pick one from `socrata_list_portals`, or omit `domain`, using `query` in place of any `categories` or `tags` |
| `invalid_domain` | `ValidationError` | `domain` is not a hostname after normalization | Pass a bare portal hostname or pick one from `socrata_list_portals` |

Zero matches is not an error: the tool returns an empty `results` array with a `notice` that echoes the filters and suggests how to broaden.

---

### `socrata_get_dataset`

**Input schema:**

| Field | Type | Description |
|:------|:-----|:------------|
| `domain` | `string?` | Portal the dataset lives on, as a bare hostname; URL forms are reduced to the host. Defaults to `SOCRATA_DEFAULT_DOMAIN`, which is wrong for another portal's ID. |
| `dataset_id` | `string` | Four-by-four dataset ID (e.g., `kzjm-xkqj`). Portal-scoped: obtain from `socrata_find_datasets` together with that result's `domain`. Advertises `pattern: ^[A-Za-z0-9]{4}-[A-Za-z0-9]{4}$` and reaches the handler lowercased (SODA serves IDs lowercase only); a malformed ID fails argument validation (`-32602`) before any request. |

**Output** `{ dataset_id, canonical_dataset_id?, domain, url?, name, asset_type?, provenance?, created_at?, row_label?, row_identifier?, attachments?: [{ name?, url }], file?, external_urls?, view_query?, description?, category?, tags, row_count?, row_count_source?, data_updated_at?, license?, attribution?, attribution_link?, custom_metadata?, columns: [{ field_name, data_type, description?, non_null_count? }] }`.

The tool and dataset resource read `attribution`, `attributionLink`, `metadata.custom_fields`, `queryString` (`view_query`, copied verbatim when non-blank on filtered views), `blobId`/`blobFilename`/`blobMimeType`/`blobFileSize` (`file`, with download URL `https://<host>/api/views/<canonicalId>/files/<blobId>`), and external link URLs from the same views record. `url` carries the canonical portal page URL (`https://<domain>/d/<canonical_id>`). For link assets (`assetType` of `href` or `federated_href`, or `viewType === 'href'`), `external_urls` collects deduplicated valid HTTP(S) URLs in first-seen order from `metadata.accessPoints` followed by each `metadata.additionalAccessPoints[].urls` map. The server builds file and attachment URLs from the normalized host and encodes each file ID as a path segment. The portal page `url` and each `external_urls` entry pass `validHttpUrl`, which rejects non-strings, CR/LF/TAB characters, non-`http:`/`https:` schemes, schemeless forms (`https:host`), and any userinfo or credentials (`user:pass@`, `user@`, `:@`) in the authority. `custom_metadata` keeps the portal's grouping and labels because update frequency and coverage have no common keys across portals. These are publisher statements. Use row queries to measure actual coverage.

The same record supplies `provenance` and the creation time (`createdAt` in epoch seconds, rendered as UTC). `metadata.rowLabel` supplies `row_label` after trimming, except for a blank or the default “Row” in any case. `row_identifier` is the API field of the visible column matching `rowIdentifierColumnId`. Each field stands alone even if row counts are missing.

`metadata.attachments` supplies supporting documents in portal order. A usable `assetId` points to `/api/views/<canonicalId>/files/<assetId>`. Older entries with only a `blobId` use `/api/assets/<blobId>`. Each link keeps the supplied `name` or `filename` when available. The server returns URLs without downloading the documents.

`dataset_id` is always the requested ID. Some IDs are aliases: the views API answers them from the requested host with another dataset's record (data.nj.gov `5it6-gc2r` carries `id: "t6tk-mr48"`, 2026-11-08). That record is the dataset, and its columns are what the alias's own row endpoint serves, not the canonical ID's (`5it6-gc2r` has `geocoded_column` as a `point` plus `geocoded_column_*` text subcolumns; `t6tk-mr48` has one `geocoded_column` of type `location`). So `canonical_dataset_id` carries the record's `id` only when it differs, on `structuredContent`, the resource, and the `content[]` ID line (` | **Canonical ID:** t6tk-mr48`), and queries keep the requested ID.

Key column fields from the `api/views/{id}.json` response: `fieldName`, `dataTypeName`, `description`, `renderTypeName`, `cachedContents.non_null` (for `nonNullCount`). Computed region columns (prefix `:@computed_region_`) are filtered from the column list to reduce noise. `asset_type` is the views response's `assetType` (it matched Discovery's `type` on 26 of 26 assets across 11 types), with the same description as on `socrata_find_datasets`, and `**Type:**` on the `content[]` ID line; absent when the response carries none. No parents are reported here: the views API's `modifyingViewUid` is null on 7 of 20 sampled maps and charts, so `parent_dataset_ids` comes only from `socrata_find_datasets`. The `socrata://datasets/{domain}/{datasetId}` resource carries the same `asset_type`.

**Errors:**

| Reason | Code | When | Recovery |
|:-------|:-----|:-----|:---------|
| `not_found` | `NotFound` | Valid format but no such dataset on the domain queried (see [Upstream failure classification](#upstream-failure-classification)). Message: `Dataset <id> not found on <domain>.`; `error.data` carries `domain` and `dataset_id` | Leads with the portal mismatch: retry with the `domain` from the same `socrata_find_datasets` result. When a best-effort Discovery `?ids=` lookup places the ID on another portal (`data.found_on_domain`), the hint names it: `<id> is on <portal> — retry with domain "<portal>".` |
| `unknown_domain` | `NotFound` | The domain does not serve the Socrata API to this server (see [Upstream failure classification](#upstream-failure-classification)). Fails on the first attempt | Check the hostname for typos; pass a bare portal hostname or pick one from `socrata_list_portals` |
| `invalid_domain` | `ValidationError` | `domain` is not a hostname after normalization | Pass a bare portal hostname or pick one from `socrata_list_portals` |
| `rate_limited` | `ServiceUnavailable` | 429 from the SODA views endpoint, whatever the body; the upstream `Retry-After` rides on `data.retryAfter` | Retry after delay; set `SOCRATA_APP_TOKEN` for higher per-IP limit |
| `retry_deadline_exceeded` | `Timeout` | The portal did not answer within the call's 50-second deadline, retries included (see [Upstream timing](#upstream-timing)) | Retry the same call shortly; a repeated timeout points to a degraded portal |

The two-stage Discovery lookup (`lookupCatalogRecord`) runs only on a `not_found` (and, on `socrata_query_dataset`, on a `not_tabular`: SODA's non-tabular 403 or a row answer with no fields). It probes US Discovery first and consults EU Discovery only when US returns HTTP 200 with an empty `results` array, sharing one 2.5 s budget (`DISCOVERY_LOOKUP_TIMEOUT_MS`) capped by what is left of the call's deadline (outside the retry loop). Any failure (timeout, non-200, malformed body, network) stops immediately and leaves the original error unchanged. An ID Discovery reports under the queried domain or a known catalog alias of it (`kzjm-xkqj` → `cos-data.seattle.gov` for `data.seattle.gov`) is not a mismatch.

---

### `socrata_query_dataset`

**Input schema:**

| Field | Type | Description |
|:------|:-----|:------------|
| `domain` | `string?` | Portal the dataset lives on, as a bare hostname; URL forms are reduced to the host. Defaults to `SOCRATA_DEFAULT_DOMAIN`, which is wrong for another portal's ID. The output `domain` is the normalized host. |
| `dataset_id` | `string` | Four-by-four dataset ID. Portal-scoped: obtain from `socrata_find_datasets` together with that result's `domain`. Same schema as `socrata_get_dataset`: either letter case, sent lowercased; a malformed ID fails argument validation before any request. |
| `search` | `string?` | Token search (`$q`) can match numeric values and some word forms regardless of case. Prefixes, accent variants and inflections can miss. For part of a word use `where` with `caseless_contains(col, 'value')` instead. Try accent variants separately. |
| `select` | `string?` | SoQL SELECT clause — API field names (`field_name` from `socrata_get_dataset`, not display labels), aliases, aggregates: `"state, sum(deaths) as total_deaths"`. Omit for all columns. |
| `where` | `string?` | SoQL WHERE clause over API field names. An unquoted text value is read as a column name. Use bare numbers (`year=2020`), single-quoted text (`year='2020'`) and quoted ISO dates (`inspection_date >= '2026-10-01'`). Check `data_type` from `socrata_get_dataset` first. Text filters with `=` and `contains()` are case-sensitive; use `caseless_eq(col, 'value')` or `caseless_contains(col, 'value')` for case-insensitive matches. Supports `=`, `!=`, `>`, `<`, `LIKE`, `IN(...)`, `BETWEEN`, `IS NULL`, `starts_with()`, `contains()`, `caseless_eq()`, `caseless_contains()`, `AND`, `OR`, `NOT`. |
| `group` | `string?` | SoQL GROUP BY clause over API field names. Requires aggregate in `select`. |
| `having` | `string?` | SoQL HAVING clause. Filters on aggregated results. |
| `order` | `string?` | SoQL ORDER BY over API field names or `select` aliases: `"total_deaths DESC, state"` or `"date ASC, :id"`. Keep one unique order across offset pages (`:id` for plain rows where available, all grouping expressions for grouped queries, or all distinct projected values for `SELECT DISTINCT`; live updates can still shift pages). |
| `limit` | `number?` | Max rows (default 100). Max 50,000 with `SOCRATA_CLAMP_LIMITS` on, but one call returns at most 5,000: a larger value is served as 5,000, with a notice naming the offset that continues. With the switch off the schema maximum is 5,000. Use with `offset` and a unique `order` for pagination. With a canvas, a page that fills `limit` with more rows matching stages up to `stage_limit` matching rows subject to the width bound starting at `offset` whatever `limit` is — pass `offset: 0` to stage from the start, a small `limit` to stage a large match without a large inline page, or `stage: false` to skip staging. |
| `offset` | `number?` | Row offset for pagination. Keep one unique `order` across offset pages. Canvas staging also starts at this offset (excluding earlier rows when positive); pass `0` to stage from the start. |
| `canvas_id` | `string?` | DataCanvas token. When the server has a canvas and more rows match past the page, matching rows (default maximum 50,000) starting at `offset` spill to a canvas table regardless of `limit`, unless `stage` is `false`. Omit to mint new canvas. |
| `table_name` | `string?` | Name for the staged table: letters, digits, and underscores, starting with a letter or underscore, 63 characters at most; mixed-case `CANVAS_IDENTIFIER_REGEX` runs before `.toLowerCase()`, refined against SQL keywords, with blank `""` dropped by framework `blank_as_absent` (`readOnlyHint: true`). Defaults to a name derived from `dataset_id`. A name blocked by the SQL catalog gate skips staging with a rename hint. A spill under a name the canvas already holds replaces that table. A named call that stages nothing (the whole match fits the page, or the server has no canvas) says so in `notice`. |
| `stage` | `boolean?` | Default `true`: stage the matching rows when more match past the page and the server has a canvas. `false` returns the page alone — no staging request, no canvas acquired — and a `canvas_id` or `table_name` sent with it goes unused, named in `notice`. No effect on a server without a canvas. |
| `stage_limit` | `integer?` | Requested staging bound, 1–300,000, default 50,000. Independent of the inline page. No effect when staging is skipped. |

**Output** `{ rows: [object], row_count, total_count?, assembled_query, domain, dataset_id, canvas_id?, canvas_row_count?, canvas_stage_limit?, canvas_offset?, table_name?, canvas_renamed_columns? }`, with optional `notice`, `truncated`, `shown` and `cap` as enrichment.

- `total_count` counts source rows for a plain query, groups for a grouped query and distinct values for a distinct select. A short, nonempty wider page establishes `offset + fetched` before slicing. A full upstream page or an empty page at positive `offset` triggers a bounded recount. The response includes the total only when known and larger than `row_count`.
- A full page gets `truncated` and a paging `notice` when `total_count > offset + row_count` or the recount failed, including unique-order paging guidance (`:id` for plain rows where available, all grouping expressions for grouped queries, all distinct projected values for `SELECT DISTINCT`; restart at `offset: 0` if adding or changing `order`; live updates can still shift pages). If the server lowered the requested limit, the notice gives both limits and the next offset.
- Zero-row notices at `offset: 0` (or when `total_count` is `0`) are clause-aware (`zeroRowNotice`): they echo supplied `where`, `search`, and `having` clauses and tailor recovery without blaming syntax or inferring column types, appending `=` / `contains()` case-sensitivity guidance (`caseless_eq` / `caseless_contains`, or a grouped count) whenever `where` is present. An empty page at `offset > 0` gets a past-the-end `notice` naming the match size when known, or a may-be-past-the-end `notice` when the recount failed, both with unique-order paging guidance.
- `canvas_id`, `canvas_row_count`, `canvas_offset`, `canvas_stage_limit` and `table_name` are included on successful spills. `canvas_stage_limit` is the effective bound while `canvas_row_count` reports the rows actually staged. The spill fires when more rows match past the page and `stage` is not `false`, and stages the matching set in **one SODA request** (`$limit` set to the effective staging bound, the caller's clauses and `$offset`, no tiebreaker order) into a **bounded copy** — up to `stage_limit` rows starting at `canvas_offset` whatever `limit` was, reported in `canvas_row_count` — and `socrata_dataframe_query` runs SQL over that staged copy, with `table_name` as the `FROM` target. When `canvas_offset > 0`, earlier rows are excluded and both `notice` and `content[]` advise rerunning with `offset: 0` to stage from the start; when `total_count` exceeds `canvas_offset + canvas_row_count`, page with `offset` using a unique order to reach rows beyond it. The inline `rows` stay bounded by the served limit. Only `:@computed_region_*` columns are excluded from the spilled table (explicitly selected `:id`, `:updated_at`, etc. stay); if no stageable columns remain, staging is skipped without minting a fresh canvas. Remaining column names run through a two-pass deterministic sanitizer (`buildStagingPlan` / `pickCanvasColumnName`): Use field metadata order first, then sort remaining observed keys. This keeps sparse rows from reassigning names. Without metadata the guarantee requires the same observed keys. Pass 1 keeps usable original names case-insensitively; Pass 2 maps reserved SQL keywords (`group` → `group_`), system-catalog names (`pg_tables` → `pg_tables_`), system fields (`:id` → `_id`), non-identifier chars, >63-char names, and collisions (`_2`, `_3`, …), reporting every rename in `canvas_renamed_columns: [{ field_name, canvas_name }]` and `content[]`. The notice previews up to five renames. On a spill the truncation `notice` names the table, `socrata_dataframe_describe`, and `socrata_dataframe_query`, and reports any replaced table and prior row count, renamed columns, and unresolved/non-numeric `TRY_CAST` caveats; without a spill it gives paging guidance.
- Staging is best-effort. A caller-supplied `canvas_id` is resolved before the staging fetch, while minting a fresh canvas is deferred until rows and stageable columns are ready for registration. If registration fails or is cancelled, the handler attempts to drop a newly created canvas. When the staging request fails or the call's deadline cuts it off, the call still succeeds with its inline rows and no `canvas_id`, and the `notice` says why nothing was staged. Caller cancellation fails the call.
- `stage: false` answers as a server without a canvas does: the same `rows`, `row_count`, `total_count` (the same recount rules apply), `truncated`, `shown`, `cap`, and paging `notice`, with no staging request and no canvas acquired, so a held canvas's tables are untouched. A `canvas_id` or `table_name` it carries goes unused, and the `notice` names it (`Nothing was staged: stage is false, so canvas_id … went unused.`).
- The spilled table is typed from the `X-SODA2-Fields` / `X-SODA2-Types` headers of the query response, keyed by original `field_name` before renaming. When those headers are missing or do not pair up on an **unprojected** spill (`(!select || select.trim() === '*') && !group`), the handler falls back once to `/api/views/<id>.json` (`fetchViewsFieldTypes`, normalizing `calendar_date` → `floating_timestamp` and `checkbox` → `boolean`; skipped on projections because projected aliases and aggregates are absent from `/api/views`). SODA `number` fields (aggregate aliases such as `count(*) as n` included) register as `DOUBLE` only when every non-null/non-undefined staged value parses as a finite IEEE-754 double (`allFiniteDoubles`; all-null `number` columns stay `DOUBLE`), so `year > 2020` works without a cast. A `number` column holding non-numeric values stays inferred (`VARCHAR`), and `notice` directs the caller to `socrata_dataframe_describe` and `TRY_CAST(col AS DOUBLE)`. Every other column keeps the type inferred over all staged rows — `boolean` → `BOOLEAN`, geo objects → `JSON`, `text` and `floating_timestamp` → `VARCHAR`. Timestamps stay `VARCHAR` because the canvas appender reads offset-less ISO strings as host-local time; `CAST(date AS TIMESTAMP)` keeps the wall-clock value. A header/views field null in every staged row still gets a column; when field types remain unresolved (e.g., wide headerless projection or failed views lookup), the spill uses inferred types (omitting all-null columns), logs a warning, and adds a `TRY_CAST(col AS DOUBLE)` caveat to `notice`. `DOUBLE` holds about 15–17 significant digits, so a longer `number` value rounds on the canvas while the inline `rows` keep the exact string.

**SODA 2.1 quirks surfaced in output:**
- The column schema (`socrata_get_dataset`) gives the type for comparisons. SODA numbers arrive as strings and stage as `DOUBLE` when type metadata is available and values are finite numbers.
- Inline `rows` keep computed region columns (`:@computed_region_*`) when the portal supplies them.

**Tip in description** (not in output): To enumerate distinct values for a column, use `select: "col, count(*) as n"` + `group: "col"` + `order: "n DESC, col"` (tie-breaking on the group column keeps offset pages stable).

**Errors:**

| Reason | Code | When | Recovery |
|:-------|:-----|:-----|:---------|
| `not_found` | `NotFound` | No such dataset on the domain queried (same classification and shape as `socrata_get_dataset`) | Same as `socrata_get_dataset`: portal mismatch first, naming the holding portal when US or EU Discovery knows it |
| `unknown_domain` | `NotFound` | The domain does not serve the Socrata API to this server (same classification as `socrata_get_dataset`) | Check the hostname for typos; pass a bare portal hostname or pick one from `socrata_list_portals` |
| `not_tabular` | `ValidationError` | The asset has no queryable rows: SODA's non-tabular 403, or a 2xx row answer whose `X-SODA2-Fields` header parses as `[]` (a map, chart, calendar, or visualization answers with one `{}` per source row), checked before the recount and staging. On either path one two-stage Discovery `?ids=` lookup (`lookupCatalogRecord`) adds `data.asset_type` and `data.parent_dataset_ids` when listed; `data` also carries `host` and `dataset_id`, plus `status: 403` on the 403 path, whose request is never repeated | Names parent tables when listed (`a7mk-8suc is a map built on t6tk-mr48; query that dataset_id on data.nj.gov.`, `one of those dataset_ids` for several) and, for `file`, `href`, `federated_href`, and `story` assets, directs callers to `socrata_get_dataset` with the same `domain` and `dataset_id` for the portal page URL and any file download or external links; without a listed parent, also suggests `socrata_find_datasets` with `only: "datasets"`. Fallback declared recovery leads with `socrata_get_dataset` or `socrata_find_datasets` `only: "datasets"` |
| `query_rejected` | `ValidationError` | A gateway refused query clauses but accepted a bare row diagnostic | Simplify the query; use SoQL `case(condition, value, true, fallback)` for conditional aggregates |
| `invalid_domain` | `ValidationError` | `domain` is not a hostname after normalization | Pass a bare portal hostname or pick one from `socrata_list_portals` |
| `soql_error` | `ValidationError` | Any 400 with a SODA error body. `data.socrataCode` carries the upstream code (`code` from the compiler, `errorCode` from the query coordinator) and `data.column` the offending token when upstream names one. The message drops the coordinator's `; position: Map(…)` echo of the expanded SELECT. On a type mismatch, and on an unknown column upstream names, one bare `$limit=0` row request reads each field's SODA type from `X-SODA2-Fields` / `X-SODA2-Types`, falling back once to `/api/views/<id>.json` (normalized via `VIEWS_TYPE_NORMALIZATION`) within the same 15 s budget when `$limit=0` returns a headerless 200 JSON row array: `data.referenced_columns` (`[{ field_name, type }]`) lists the fields the select, where, group, having, and order clauses name as whole identifiers outside quoted literals (a function name or a name after `AS` is never read as a field), and `data.similar_columns` the field names (system fields excluded, header order) sharing a `_`-separated word of two or more characters with `data.column`, or within two edits of a `data.column` of four or more characters. Each is absent when nothing matches or the read fails, which leaves the error as it was. A 400 without a SODA body stays a generic `InvalidParams` | Chosen per code in the handler: `query.compiler.malformed` → use API field names, check single-quote quoting with doubled embedded apostrophes (`dba='WENDY''S'`), and omit all 5 clause keywords (`SELECT`, `WHERE`, `GROUP BY`, `HAVING`, `ORDER BY`); `query.soql.no-such-column` → name the token and, when listed, the similar field names, else use its `field_name`, and single-quote it if it is a text value; `query.soql.type-mismatch` → the referenced columns and their types when listed, quoting rules including ISO date/`fixed_timestamp` comparisons, and cast examples where appropriate; `query.soql.no-such-function` → casts are written `col::type`, and the function list at https://dev.socrata.com/docs/functions/; `query.soql.column-not-in-group-bys` → every non-aggregated expression in `select` and `order` must appear in `group` (noting omitting `select` expands to `SELECT *`); `query.soql.aggregate-in-ungrouped-context` → aggregates belong in `select`, `having`, and grouped `order`, not `where` (move aggregate filters to `having` with `group`); any other code → the declared generic recovery. Field names and casts render as code in `content[]` |
| `rate_limited` | `ServiceUnavailable` | 429 from SODA endpoint, whatever the body. The service error keeps the upstream `Retry-After` on `data.retryAfter`, and the retry loop waits that long instead of backing off exponentially | Retry after delay; set `SOCRATA_APP_TOKEN` for higher per-IP limit |
| `retry_deadline_exceeded` | `Timeout` | The portal did not answer the query within the call's 50-second deadline, retries included (see [Upstream timing](#upstream-timing)) | Narrow `where` or omit `order` if ordering and stable pagination are unnecessary |

---

### `socrata_list_portals`

**Input schema:**

| Field | Type | Description |
|:------|:-----|:------------|
| `query` | `string?` | Match all words across domain, organization and location in any order, ignoring case and accents. Keep literal domain and organization substrings except when `US` or `USA` names the United States. Match two-letter codes and jurisdiction words such as “state” as whole words when combining fields. |
| `limit` | `number?` | Defaults to the curated list size (61), range 1–200. |
| `offset` | `number?` | Pagination offset. |

**Output:** `{ portals: [{ domain, organization?, location, dataset_count }], totalCount, notice? }`.

Backed by a curated list of 61 known portals (`KNOWN_PORTAL_COUNT = 61`: 53 on the US Discovery catalog — US cities, states, counties, federal agencies, Canada, Colombia, Australian Capital Territory — plus 8 entries on the EU Discovery catalog; the Discovery `/domains` listing endpoint returns 404). Per-portal dataset counts come from one Discovery `?domains=<domain>&search_context=<domain>&only=dataset&limit=0` query per portal routed directly to that portal's catalog (US or EU) — the same portal scope `socrata_find_datasets` uses, so federated catalogs count (Austin, Illinois, Mesa, San Francisco) and Seattle's alias join counts `cos-data.seattle.gov` — cached ~24 hours. Filtering and pagination are applied client-side. Unlisted portals can still be searched directly by `domain` in `socrata_find_datasets`.

**Errors:** none declared. A count that fails, or that the call's 50-second deadline cuts off, keeps that portal's last known value (`dataset_count: null` when it has none); a deadline cut also leaves the cache due for the next call. The listing itself cannot fail on an upstream error. An empty page at `offset > 0` gets a `notice` naming the offset to page below.

---

### `socrata_dataframe_query` and `socrata_dataframe_describe`

Available when the server has a DataCanvas (`CANVAS_PROVIDER_TYPE=duckdb`, the default). Follow the DataCanvas patterns from the `api-canvas` skill.

**`socrata_dataframe_query` inputs:** `canvas_id` (string, required), `sql` (string, SELECT-only SQL), `limit` (number?, default 1000; max 50,000 with `SOCRATA_CLAMP_LIMITS` on, 10,000 with it off). One call returns at most 10,000 rows, the DataCanvas default row limit, above which the provider rejects a query outright: a larger `limit` is served as 10,000. The tool takes no `offset`, so when more rows match, the `notice` gives the SQL paging recipe — `ORDER BY` a unique column (`ORDER BY ALL` when none is unique), `LIMIT 10000`, `OFFSET` raised by 10,000 per call.

**`socrata_dataframe_query` output:** `{ rows: [object], rowCount, sql }`. In `content[]` the `**SQL:**` echo is a code span, or a fenced `sql` block when the SQL spans lines; `structuredContent` carries it unchanged. Note: SODA `number` columns are staged as `DOUBLE` when type metadata is available and all non-null values parse as finite numbers (see the `socrata_query_dataset` spill note), so numeric comparisons work without a cast; text, timestamp, and unresolved or non-numeric columns stay `VARCHAR` — cast numbers with `TRY_CAST(col AS DOUBLE)` and compare times with `CAST(date AS TIMESTAMP)`.

**`socrata_dataframe_describe` inputs:** `canvas_id` (string, optional in the schema, but required in practice when canvas is enabled — canvases cannot be enumerated, so omitting it fails with `canvas_id_required` instead of listing tables).

**`socrata_dataframe_describe` output:** `{ tables: [{ table_id, row_count, columns: [{ name, type }] }], canvas_id? }`. No registration time: the canvas `TableInfo` does not carry one.

**Errors** (both tools): `canvas_not_found` / `NotFound` when the canvas_id doesn't match any active canvas — canvas tokens cannot be listed, so re-run `socrata_query_dataset` to stage a fresh canvas. `socrata_dataframe_describe` additionally throws `canvas_id_required` / `ValidationError` when canvas is enabled and `canvas_id` is omitted. `socrata_dataframe_query` lifts SQL-gate refusal reasons into `sql_rejected` with `data.gateReason` and copies the gate's own `recovery.hint` into a plain `recovery` object so the framework's default-recovery wrapper does not replace it with the umbrella `sql_rejected` hint.

---

## Workflow Analysis

### Discovery → Inspect → Query (primary agent workflow)

| # | Tool | Purpose |
|:--|:-----|:--------|
| 1 | `socrata_find_datasets` | Discover datasets matching the topic; get dataset IDs and domains |
| 2 | `socrata_get_dataset` | Inspect schema — column names, types, descriptions — before writing queries |
| 3 | `socrata_query_dataset` | Execute query; optional canvas spillover for large result sets |
| 4 | `socrata_dataframe_query` | (Optional) SQL over the bounded result set spilled to canvas when enabled |

### Portal-first workflow (agent doesn't know which portal to target)

| # | Tool | Purpose |
|:--|:-----|:--------|
| 1 | `socrata_list_portals` | Find the right portal by city/agency name |
| 2 | `socrata_find_datasets` | Search with `domain` scoped to that portal |
| 3+ | (same as above) | |

---

## API Reference

### SoQL Quick Reference (SODA 2.1)

| Clause | Parameter | Example |
|:-------|:----------|:--------|
| Column select + aggregates | `$select` | `type, count(*) as n` |
| Row filter | `$where` | `year=2023 AND state='WA'` |
| Full-text search | `$q` | `fire emergency` |
| Group by | `$group` | `type` |
| Filter on aggregates | `$having` | `count > 100` |
| Sort | `$order` | `n DESC, type` |
| Pagination | `$limit`, `$offset` | `limit=100`, `offset=200` |
| Row count | `$select=count(*)` | returns `[{"count":"12345"}]` |

**Column references:** API field names (`field_name` from `socrata_get_dataset`), never display labels — a label matches only when it equals the field name up to case, and one containing a space fails to parse. Omit clause keywords (`SELECT`, `WHERE`, `GROUP BY`, `HAVING`, `ORDER BY`).

**String quoting and case sensitivity:** Quote text values with single quotes (`state='California'`), doubling embedded apostrophes (`dba='WENDY''S'`); SODA also accepts double quotes. An unquoted value is read as a column name and fails as `query.soql.no-such-column`. `=` and `contains()` text comparisons are case-sensitive; use `caseless_eq(col, 'value')` or `caseless_contains(col, 'value')` for case-insensitive matches.

**Type matching** uses the column's `data_type` from `socrata_get_dataset`. Use `year=2023` for `number`, `year='2023'` for `text`, and `inspection_date >= '2026-10-01'` for `calendar_date` (`floating_timestamp` in SODA response headers). A cast to text would compare strings lexically.

**Computed regions:** Columns prefixed `:@computed_region_` are geospatial join columns added automatically. Filter them in schema display to reduce noise.

### Discovery API Filters

`GET https://api.us.socrata.com/api/catalog/v1` (default; unscoped searches) and `GET https://api.eu.socrata.com/api/catalog/v1` (domain-scoped fallback on US `Domain not found` 404, European curated portal counts, and second stage of `lookupCatalogRecord`).

| Param | Description |
|:------|:------------|
| `q` | Full-text search |
| `provenance` | `official` or `community`. Omit for both. |
| `domains` | Comma-separated portal domains to scope search |
| `search_context` | Portal to answer as — adds the datasets it federates from other tenants, reported under its own domain, and switches `categories` and `tags` to that portal's own vocabulary (`tags=covid19&search_context=data.cdc.gov` → 19; with `domains=data.cdc.gov` alone → 0). One portal: a repeated value keeps the first, a comma-joined one answers 404 |
| `ids` | Dataset IDs to look up (used for the `not_found` holding-portal lookup) |
| `categories` | Repeated param, one per category; values are ORed (a comma-joined value matches nothing). Under `search_context`, matched against the portal's `domain_category`; without it, Socrata's global `classification.categories`, so the tool requires `domain` |
| `tags` | Repeated param, one per tag; values are ORed. Under `search_context`, matched against the portal's `domain_tags`; without it, Socrata's global `classification.tags`, so the tool requires `domain` |
| `only` | Asset type: `datasets`, `maps`, `files`, `calendars`, `stories` |
| `limit` | Page size. The tool serves at most 100 per call |
| `offset` | Pagination offset. Discovery answers HTTP 400 when `offset + limit` passes 10,000, and `resultSetSize` stops counting at 10,000 |
| `order` | Sort: `relevance`, `page_views_total`, `created_at`, `updated_at` |

### Rate Limits

| Mode | Limit |
|:-----|:------|
| No token | Throttled shared pool per source IP (undocumented exact rate) |
| With `X-App-Token` | ~1,000 requests/hour per token |
| SODA response headers | No rate-limit headers returned — implement conservative spacing (200–500ms) |

---

## Upstream failure classification

Primary requests use `fetchJsonResponse` with `withRetry` (up to three retries with 500 ms base backoff). Recovery lookups and recounts have separate bounds under the same deadline. See [Upstream timing](#upstream-timing). A reason in the Outcome column fails on the first attempt; "retried" means it is transient and spends every attempt before surfacing, or until the deadline ends them.

| What the portal host (or Discovery) did | Outcome |
|:----------------------------------------|:--------|
| `domain` is not a hostname after normalization | `invalid_domain`, before any request |
| Portal hostname has no DNS record (`ENOTFOUND`, Bun or Node shape) | `unknown_domain` |
| `api.us.socrata.com` or `api.eu.socrata.com` (`DISCOVERY_HOSTS`) has no DNS record, `EAI_AGAIN`, connection reset/refused, timeout | Retried |
| 404 with a SODA error body (`code`/`errorCode`, or `error: true`, plus `message`) | `not_found` |
| 404 without a SODA error body (HTML page, empty, another platform's JSON) | `unknown_domain` |
| Discovery 404 (`{"error":"Domain not found: …"}`) | `unknown_domain` (domain-scoped `findDatasets` tries `api.eu.socrata.com` once after US answers this 404 before surfacing `unknown_domain`) |
| 403 with a SODA body naming the app token, token configured | Token disabled for the process; the call is repeated keyless once |
| 403 with SODA's `no row or column access to non-tabular tables` message | `not_tabular`, first attempt; one Discovery `?ids=` lookup names the asset type and parents when listed (the tables a story embeds), and its failure leaves `not_tabular` with the declared recovery: find a queryable table with `only: "datasets"` |
| 2xx row answer whose `X-SODA2-Fields` header is `[]` (a map, chart, calendar, or visualization) | `not_tabular`, before the recount and staging; one Discovery `?ids=` lookup names the asset type and parents when listed, and its failure (any status, timeout, malformed body, no parent) leaves `not_tabular` with the declared recovery. A table names its fields even on a zero-match `where` or an all-null projection, and a response with no `X-SODA2-Fields` header keeps the rows |
| 403 with any other SODA body (private dataset, token already disabled) | Generic `Forbidden`, first attempt |
| 403 without a SODA body (a gateway page) | `not_found` carrying `status: 403`; if the Discovery ID lookup lists the ID on this same host, `unknown_domain`. For a clause-bearing row query only, a successful bare-row diagnostic instead yields `query_rejected` |
| 400 with a SODA body | `soql_error`; a type mismatch, or an unknown column upstream names, on the first row request adds one bare `$limit=0` field-type read (falling back once to `/api/views/<id>.json` within the shared 15 s budget on a headerless 200 JSON row array) |
| 429, any body | `rate_limited`, retried, honoring `Retry-After` |
| 5xx other than 501 | Retried (an outage on a real portal looks the same as one anywhere else) |
| 501, and any other 4xx | Generic code for the status (`httpErrorFromResponse`), first attempt — except 408 and 425, which map to `Timeout` and are retried |
| 2xx that is not JSON, after a redirect to another host | `unknown_domain` |
| 2xx that is not JSON, from the requested host | Retried (`ServiceUnavailable`) |
| 2xx JSON that is not the thing requested (`/resource` not an array; views `id` ≠ the requested ID), after a redirect to another host | `unknown_domain` |
| 2xx JSON that is not the thing requested, from the requested host (`/resource` not an array; views `id` missing or not a four-by-four — a different four-by-four is an alias's record and succeeds with `canonical_dataset_id`) | Views: `not_found`; `/resource`: `unknown_domain` |

A `not_found` from `get`, `query`, or the dataset resource always runs the one-attempt Discovery `?ids=` lookup described under `socrata_get_dataset`; `unknown_domain` never does. Discovery indexes some hosts that no longer serve SODA (`data.oxnard.org`, 2 entries on 2026-09-22), so a scoped `socrata_find_datasets` can return IDs whose `socrata_get_dataset` then fails as `unknown_domain`; the catalog answer is reported as-is. The canvas staging request (`fetchStagingRows`) and the best-effort recount use the same classification but run only after the first page succeeded; a failure of either leaves the page standing (the recount omits `total_count`, staging omits `canvas_id` and says so in the `notice`), and only the caller's cancellation fails the call.

---

## Upstream timing

Every upstream request one tool call or resource read makes shares a single 50-second deadline: each request's attempts and backoffs, the Discovery `?ids=` lookup, the bare-row diagnostic, the `soql_error` field-type read, the recount, and the staging request. The deadline ends before the 60-second request timeout MCP SDK clients apply by default, so a slow portal reaches the caller as a typed error rather than a client-side timeout.

| Request | Bound |
|:--------|:------|
| Row, views, and Discovery requests | The deadline's remainder, retried only while an attempt fits |
| Discovery `?ids=` lookup, `domain_categories`, bare-row diagnostic | One attempt, `min(2.5 s, remainder)` |
| Ordered, grouped or distinct inline page below 5,000 | After five seconds without headers on the first attempt, allow one concurrent 5,000-row read within the same deadline. Cancel unused work. `assembled_query` describes the served page. |
| `soql_error` field-type read, recount | One attempt, `min(15 s, remainder)` |
| Staging request | The deadline's remainder, retried only while an attempt fits |

Expiry fails as `Timeout` (`-32004`) with `reason: retry_deadline_exceeded`, `retryable: true`, and `data.host` and `data.deadlineMs`. An expiry that follows a 429 reports `rate_limited` instead, since the portal's throttling is the cause. `retry_deadline_exceeded` is declared on `socrata_query_dataset`, `socrata_get_dataset`, and `socrata_find_datasets`; `socrata_list_portals` declares no errors: a count it did not fetch keeps its last known value, or is `null` when it has none.

---

## Design Decisions

A gateway refusal of a clause-bearing query is checked with one bare `$limit=1` row request only after Discovery confirms the dataset on the same portal. The diagnostic has its own 2.5 s timeout and no retries or recursive lookups. A successful row array proves the query was rejected, so `query_rejected` recommends simplifying the query and using SoQL `case(condition, value, true, fallback)` for conditional aggregates. A refused or inconclusive diagnostic preserves `unknown_domain` and the original gateway cause. Caller cancellation propagates through both Discovery and the diagnostic.

Canvas table names replace the dataset ID's hyphen with an underscore and append `_rows`. Digit-leading IDs additionally receive `t_` so every name is a valid SQL identifier; existing letter-leading names remain stable.

| Decision | Choice | Reasoning |
|:---------|:-------|:---------|
| SODA version | 2.1, not 3.0 | SODA 3.0 requires mandatory auth (app token for every request). 2.1 is fully public. All portals support 2.1; SODA 3.0 rollout is still in progress. |
| Multi-portal vs. single-portal | Multi-portal with `domain` param + env var default | The entire value prop is any portal. Single-portal design would just reproduce the CDC server. |
| Domain parameter strategy | Use `SOCRATA_DEFAULT_DOMAIN` for dataset metadata and queries. Leave searches unscoped unless the caller supplies `domain`. | Agents that always target one portal don't need to repeat it; agents hopping portals can override per call. |
| SoQL exposure | Structured params (`select`, `where`, `group`) + `search` shortcut | Raw SoQL string would require agents to know SoQL syntax. Structured params are safer and composable. The assembled query is returned so agents can learn the pattern. |
| Dataset discovery: cross-portal vs. per-portal | Both exposed via single tool; `domain` scopes to per-portal | Cross-portal is the power move; per-portal is common. One tool handles both rather than two separate discovery tools. |
| Discovery domain aliases | Static alias map comma-joined into the `domains` filter (`data.seattle.gov` also searches `cos-data.seattle.gov`) | Some portals keep a public vanity domain for direct dataset access but index their catalog under a separate Socrata tenant, so a Discovery search scoped to the vanity domain alone returns nothing. Augmenting the filter with the known sibling (never substituting) keeps the advertised domain usable. The same join applies to the per-portal dataset count, so `socrata_list_portals` and `socrata_find_datasets` agree. A domain Discovery does not index is answered with a 404 `Domain not found`, surfaced as `unknown_domain` rather than a risky unscoped fallback. |
| Federated portal catalogs | Every portal-scoped Discovery request also sends `search_context=<domain>`; no alias entries for hub-federated portals | Many portals publish through a data-hub or internal tenant and federate the public view to their own domain, so `domains=<domain>` alone counted near zero (live 2026-09-22: `data.austintexas.gov` 0, `data.illinois.gov` 0, `data.mesaaz.gov` 18, `data.sf.gov` 4). `search_context` makes Discovery answer as the portal: it adds the federated datasets (710, 297, 321, 666) and reports them under the portal's domain, where SODA serves them. Alias entries were rejected: San Francisco's catalog sits under no tenant a `domains` filter can name, and an alias to a hub would have reported results under the hub or an internal tenant. Portals that federate nothing keep identical counts. |
| Curated portal hosts | Each `KNOWN_PORTALS` entry is the host that serves SODA without a redirect | `data.sfgov.org` 301-redirects to `data.sf.gov`; listing the canonical host means the domain callers are told to use answers directly. A member whose Discovery scope answers 404 `Domain not found` is dropped rather than listed with a permanent `null` count (`data.iowa.gov`, 2026-09-22 — its SODA endpoint is an HTML 404 too). |
| Upstream error classification | Status first, then whether the SODA API itself wrote the body; the full table is [Upstream failure classification](#upstream-failure-classification) | Socrata error bodies vary by subsystem (`{code, message}`, `{error: true, message}`, Discovery's `{error: "<message>"}`), so gating a reason on one key dropped it for the others. What separates the portal from something else answering is not a single key but whether the body is any SODA error shape: every live Socrata 404 carries one, while an HTML page, a gateway page, or another platform's JSON 404 (`catalog.data.gov`) does not. Errors are built from `httpErrorFromResponse` so the upstream `Retry-After` survives into the retry loop. |
| A 2xx is data only when it is the thing requested | `/resource` must be a JSON array; `/api/views/<id>` must carry `id === <id>`, or, answered from the requested host, any four-by-four `id` | A redirect can land anywhere: `data.oxnard.org` redirects every SODA path to an unrelated OpenGov JSON page, which read as a dataset with no name and no columns. The views API usually echoes the requested `id` (60 of 60 sampled assets, maps and filtered views included), but an alias ID gets its canonical record from the requested host itself (data.nj.gov `5it6-gc2r` → `t6tk-mr48`, 2026-11-08; the alias is not in the Discovery catalog), and an exact match failed it as `not_found` while `socrata_query_dataset` returned its rows. A same-host record with a four-by-four `id` is the portal's own answer; its name and columns are not conditions, since real records can be sparse. After a redirect to another host only the exact `id` counts, so `data.oxnard.org` stays `unknown_domain` and `data.sfgov.org` → `data.sf.gov` still succeeds. `dataset_id` stays the requested ID — the record's columns describe that ID's row endpoint, and the resource URI and `socrata_query_dataset` are keyed by it — with the record's `id` as `canonical_dataset_id` when it differs. The success path stays one views request. The dataset resource relies on the same service check rather than a second one of its own. |
| DNS name-not-found is not transient | `ENOTFOUND` from the portal host → `unknown_domain`; every other network error keeps retrying | `withRetry` treats any non-`McpError` throw as transient, so a mistyped host retried for ~4 s. `ENOTFOUND` is DNS saying the name does not exist; `EAI_AGAIN`, resets, and timeouts can clear. Bun puts the code on the rejected error, Node's undici on `cause`; both are read. The Discovery host failing to resolve means this server is offline, so it stays transient. |
| Gateway 403s are a dataset question first | A 403 without a SODA body → `not_found`, then the Discovery ID lookup decides | `data.cityofberkeley.info` is a live portal whose gateway answers 403 for any dataset ID it does not serve and 200 for real ones, so calling the host "not a Socrata portal" would steer an agent off a working portal over a typo. The lookup already runs on `not_found`: an ID on another portal gets `found_on_domain`; a same-host ID yields `unknown_domain` unless a clause-bearing row query's bare control proves query sensitivity. |
| Cross-portal dataset IDs | `not_found` names ID + domain; one best-effort Discovery `?ids=` lookup names the holding portal | A four-by-four ID is only meaningful on its own portal, and `domain` defaults to one portal, so a foreign ID is the common `not_found`. One lookup on an already-failed path (~0.4 s, own 2.5 s timeout, no retries, failures ignored) turns "search again" into "retry on X". `domain` stays optional (see Domain parameter strategy). |
| Field-less row answers | A 2xx `/resource` answer whose `X-SODA2-Fields` parses as `[]` fails `not_tabular` before the recount and staging; one Discovery `?ids=` lookup names the asset type and parents | Maps, charts, calendars, and visualizations answer HTTP 200 with one `{}` per source row (77 of 77 maps across 26 portals and 30 of 30 charts, calendars, and visualizations, 2026-11-03), which read as matching rows with the source table's `total_count` and then failed to stage. Empty rows can't be the signal: an all-null projection also returns `{}` rows, but its header names the field, as a zero-match `where` names every field. Parents come from Discovery's `parent_fxf`; the views API's `modifyingViewUid` is null on 7 of 20 sampled maps and charts. |
| Catalog asset type on results | `asset_type` and `parent_dataset_ids` on `socrata_find_datasets` results, `asset_type` on `socrata_get_dataset` and the dataset resource, one shared description; `only` keeps its all-types default | 549 of 1,524 distinct results from 10 searches and 6 portal browses were not datasets, and an agent learned the type only by querying. Defaulting `only` to `datasets` would hide filtered views, often the curated slice a portal promotes, and change every existing call's results. |
| Domain normalization | One service-level normalizer to a bare lowercase hostname; non-hostnames fail as `invalid_domain` | Callers paste the address-bar form (`https://data.cdc.gov/`), which built `https://https://…` and retried a DNS failure to exhaustion. Normalizing where each URL is built covers every tool and the resource; rejecting before the request keeps a malformed value off the retry loop. |
| Invalid `SOCRATA_APP_TOKEN` handling | Degrade to keyless + one-time `WARN`, not fail | The app token is optional and keyless is the working default, so an invalid or revoked token (including mid-run revocation) shouldn't take every call down. On a 403 invalid-token response the service disables the token for the process, warns once, and retries keyless; a corrected `.env` plus restart re-enables it. |
| Canvas spillover | On by default (`CANVAS_PROVIDER_TYPE=duckdb`; `none` disables); stages a bounded copy (50,000 rows by default) in one SODA request | Large civic datasets have millions of rows. When canvas is enabled, the spill stages the matching set into a bounded copy (`canvas_row_count`) so `socrata_dataframe_query` runs SQL over more than one page — honestly a bounded subset, not the literal full set when the match exceeds the cap. DuckDB ships as a regular dependency, so the canvas is on by default; the `.mcpb` bundle, which ships without the DuckDB native, pins it to `none`. |
| Single-request staging | The spill is one SODA request with the effective staging limit, the caller's clauses and `$offset`, and no tiebreaker order; no paginated draining | SODA 2.1 sets no per-request `$limit` ceiling, and it orders ties arbitrarily per request, so `$offset` pages under a non-unique order overlap and skip rows. A tiebreaker is not available either: an `:id` order breaks grouped and aggregate queries (400) and `distinct` (500). One request is both correct and cheaper. |
| Staging width | Above 50,000 requested rows, use `min(stage_limit, max(50000, floor(2000000 / width)))` with `width` from the page’s `X-SODA2-Fields` array. Without reliable width, stay at 50,000. | Narrow projections can stage more rows without raising the default. This limits extra cells. Individual text or geometry values can still be large. |
| Per-call deadline | Every upstream request of a call shares one 50-second deadline (retries, backoffs, lookups, recount, staging), failing as `retry_deadline_exceeded` | Retries and backoffs could carry a call past the 60-second default MCP client timeout, which the caller sees as a bare client timeout; a deadline under it returns a typed, retryable error with the host and the bound. |
| Bounded `$query`-pipe recount | `total_count` counts the query as written (groups, distinct values) with `$query=SELECT … \|> SELECT count(*) AS n`, one attempt, `min(15 s, remainder)`, run before staging; it replaces omitting the count for grouped queries | The earlier source-row count could not describe returned groups, so grouped queries had no total at all; piping the query into a count gives the figure in the unit of `rows`. A grouped or distinct recount scans every match while the limited query can stop early, so the recount is bounded and best-effort: on failure `total_count` is absent and the page stands. The earlier rule (never claim an exact count without one) still holds. |
| Limit clamp | `SOCRATA_CLAMP_LIMITS` (default on) accepts a `limit` up to a ceiling above each tool's per-call cap and serves it at the cap with a notice naming the continuing offset; off, the cap is the schema maximum | Agents ask for more than a cap in one call and got a hard rejection; serving the cap and saying where paging continues costs them no retry. The schema advertises the ceiling or the cap to match, and the switch restores strict rejection for clients that want it. |
| Caller-named staged tables | `table_name` on `socrata_query_dataset` names the staged table; a spill under a name the canvas already holds replaces that table, and the `notice` reports the replacement and the prior row count | The default name derives from the dataset ID, so several filtered extracts of one dataset on one canvas collided. A caller-chosen name with the same `canvas_id` keeps them side by side; replacement stays the behavior for a repeated name, disclosed rather than silent. |
| Catalog names | Check the table name against the SQL catalog rules before acquiring a canvas or recommending a lower limit to trigger staging. | A metadata view name makes the staged table unusable. Keep the inline page and tell the caller to rename the table even when staging also requires a smaller page. |
| Staging opt-out | `stage` on `socrata_query_dataset`, default `true`; `false` sends no staging request and acquires no canvas | A quick look at a few rows otherwise paid for a 50,000-row staging request (`kzjm-xkqj` at `limit: 5`: a 1,834-byte page beside an 18 MB staging response) and minted a 24-hour canvas against the shared per-tenant cap. Staging only when a `canvas_id` or `table_name` is passed would make peeks cheap by default but change what every current caller gets back, so the default stays. |
| Category and tag filters need a domain | `categories` or `tags` without `domain` fail `domain_required` before any request | Discovery matches both against a portal's own `domain_category` / `domain_tags` only under `search_context`, which takes one portal. Without it they match Socrata's global taxonomy, which results never report: a cross-portal tag search returned nothing and a category search returned mostly other categories. `domain_category` and `domain_tags` are not Discovery filters, so no cross-portal form exists; `query` is the cross-portal search. |
| `socrata_list_portals` on a deadline | Serves a count the deadline cuts off at its last known value (`null` when it has none) and declares no error contract | The curated catalog needs no upstream call to return, so a count lookup the deadline cuts off keeps its last known value and leaves the cache due rather than failing a listing that has its answer. |
| Portal search | Filter before paging. Prefer complete organization names in any order. Interpret `US` and `USA` as country names. | Combining “City of Buffalo” with its state would otherwise also match “New York City”. Cross-field matching keeps both California counties, including San Francisco. |
| Portal resource | Serve the full curated list at the static URI. Page via `socrata_list_portals`. | MCP `resources/read` has no cursor parameter and a static URI cannot bind a continuation. |
| US + EU Discovery routing | Unscoped search stays US-only; domain-scoped `findDatasets` falls back to `api.eu.socrata.com` only on US `Domain not found` 404; `lookupCatalogRecord` probes US then EU only on an honest HTTP 200 empty `results` array within one shared 2.5 s budget; `KNOWN_PORTALS` routes each portal's count directly to its catalog | Socrata partitions European portals onto `api.eu.socrata.com`. Gating the fallback on explicit `Domain not found` 404 (and empty-200 for `?ids=`) avoids doubling latency or masking outages/429s while letting EU portals work seamlessly once a `domain` or dataset ID is given. |
| Headerless `/api/views` fallback & finite-double guard | Unprojected spills (`(!select \|\| select === '*') && !group`) and headerless `$limit=0` `soql_error` reads fall back once to `/api/views/<id>.json` (`calendar_date` → `floating_timestamp`, `checkbox` → `boolean`); `number` columns stage as `DOUBLE` only when every non-null value passes `isFiniteDoubleValue` (all-null `number` stays `DOUBLE`) | Wide Socrata tables omit `X-SODA2-Fields`/`X-SODA2-Types` headers; falling back to views recovers types without risking wrong types on projections whose aliases/aggregates are absent from views. Checking finite doubles before declaring `DOUBLE` prevents DuckDB appender crashes on dirty upstream numeric strings (`NaN`, `Infinity`, text), degrading those columns to inferred `VARCHAR` with a `TRY_CAST(col AS DOUBLE)` notice. |
| Deterministic canvas column renaming | Two-pass column sanitizer (`buildStagingPlan` / `pickCanvasColumnName`) uses metadata order, sorts remaining keys and preserves usable original names first, then sanitizes reserved SQL keywords (`group` → `group_`), catalog names (`pg_tables` → `pg_tables_`), system fields (`:id` → `_id`), non-identifier chars, >63-char names, and case-insensitive collisions (`_2`, `_3`, …), reported in `canvas_renamed_columns` and `notice` | SODA datasets contain column names DuckDB or the SQL catalog gate rejects (reserved words, `:id`, punctuation, long names). Renaming deterministically on spill lets the table register and query cleanly while keeping SODA `number` → `DOUBLE` lookup keyed by original `field_name`. |
| Computed region columns | Keep the portal response intact in inline rows. Omit `:@computed_region_*` from schema listings and strip only `:@computed_region_*` from the staged copy; defer fresh canvas minting until rows and stageable columns exist | Stripping all `:`-prefixed columns dropped explicitly selected `:id` and `:updated_at`, which now stay and rename to `_id` / `_updated_at`. Computed-region-only projections skip staging cleanly without leaking an empty canvas. |
| Unique-order paging & `canvas_offset` | Emit `canvas_offset` on every spill (including `0`) with excluded-row notice and `offset: 0` guidance when positive; document unique-order paging (`:id` for plain rows where available, all grouping expressions for grouped queries, all distinct projected values for `SELECT DISTINCT`; live updates can still shift pages) | Staging starts at the query's `offset`, so callers must know when earlier rows are absent from the canvas copy. SODA cannot accept unconditional `:id` ordering on grouped or `DISTINCT` queries, so paging stability belongs in caller guidance rather than query mutation. |
| Clause-aware zero-row & `soql_error` hints | Tailor zero-row notices to active `where`/`search`/`having` clauses (flagging `=`/`contains()` case sensitivity whenever `where` is active); add per-code recovery for `query.soql.column-not-in-group-bys`, `query.soql.aggregate-in-ungrouped-context`, and `query.compiler.malformed` (doubled apostrophes, omit all 5 clause keywords) | A generic zero-row hint blamed valid syntax and missed SODA's case-sensitive text matching; specific grouping and aggregate-context codes give the exact fix instead of the generic quoting hint. |
| Asset links, saved views, and Discovery truncation | Emit `description_may_be_truncated` when raw Discovery `resource.description.length` is 3,999 or 4,000; expose `view_query` verbatim from views `queryString`; build `file` and `attachments` links from encoded IDs and check `url` and `external_urls` (`metadata.accessPoints` + `metadata.additionalAccessPoints[].urls`) with `validHttpUrl`; point `not_tabular` recovery for `file`/`href`/`federated_href`/`story` to `socrata_get_dataset` | Discovery truncates descriptions at 4,000 chars silently, filtered views hide their defining predicates unless `queryString` is exposed, and non-tabular file/link/story assets are dead ends unless callers reach their download/external URLs via `socrata_get_dataset`. `validHttpUrl` blocks non-HTTP(S) schemes, schemeless forms, CR/LF/TAB characters WHATWG `URL.parse` strips, and userinfo/credentials in the authority. |
| Blank optional inputs & `table_name` schema | Rely on `@cyanheads/mcp-ts-core` `0.13.29` `blank_as_absent` on read-only tools (no new `SOCRATA_*` env var); `socrata_query_dataset` `table_name` validates `CANVAS_IDENTIFIER_REGEX` before `.toLowerCase()` without a manual `z.preprocess` | The framework drops `""` on `readOnlyHint: true` tools automatically, removing boilerplate while keeping mixed-case `tools/list` schema matching; `socrata_dataframe_drop` (`readOnlyHint: false`) keeps its explicit `z.preprocess`. |
| `socrata_find_datasets` `column_names` | Discovery `columns_field_name` (SoQL identifiers), computed regions dropped; display labels not returned | The labels in `columns_name` fail as SoQL identifiers once they contain a space, and a column list an agent can paste into `select` is the point of the field. Carrying both would double the per-result payload and leave the label trap in place. |
| `soql_error` recovery | Hint chosen per upstream code in the tool handler; the service classifies, and on a type mismatch or a named unknown column reads the field types with one bare `$limit=0` row request (falling back once to `/api/views/<id>.json` when headerless) | Parse errors, unknown identifiers, unknown functions, type mismatches, ungrouped columns, and aggregate-context errors have different fixes, and an unquoted text value surfaces as an unknown column — one static hint was wrong for most of them. A type mismatch names the operator and an argument type, never the column, and its fix is often a cast (`district::number` on a zero-padded text column, where quoting matches nothing), so the hint needs the referenced columns' types. The bare request's headers give them as SoQL cast names (`floating_timestamp`, where the views record says `calendar_date`), answer alias IDs, and cost a 3-byte body; when wide datasets omit those headers, `/api/views/<id>.json` recovers them normalized into the same vocabulary within the shared 15 s bound (the row endpoint plans even a zero-row read: 0.3–11.8 s live on Chicago). A cast to the column's own type repeats the mismatch, so the hint leaves it out of the casts it offers. The service keeps `socrataCode`, `column`, `referenced_columns`, and `similar_columns`; hint text is tool-facing, so it lives with the tool's contract. |
| Row count default | 100 rows, 5000 per call | Socrata's own default is 1000 with no ceiling. 100 keeps payloads manageable for typical agent workflows. The 5000 per-call cap prevents accidentally blowing context budgets on wide datasets. |
| `total_count` in query response | Include a known count only when it exceeds `row_count`. | The count helps callers page through a larger result. For a complete result it would duplicate the page size. |
| Resources vs. tools for schema | Both: `socrata_get_dataset` tool + `socrata://datasets/{domain}/{id}` resource | Tools cover tool-only agents. Resources give injectable context for clients that support them. Same data, two access paths. |
| Prompt | Single `explore_open_data` prompt | Multi-step civic data investigations are common and benefit from procedural guidance. One prompt covers the general pattern rather than domain-specific variants. |
| SODA 3.0 | Excluded | Requires mandatory auth per request; SODA 2.1 serves the same data publicly. Revisit if SODA 3.0 becomes universal and Socrata offers unauthenticated access. |
| Geographic/geospatial tools | Excluded | GeoJSON support exists in SODA 2.1, but building dedicated geospatial query tools (bounding-box search, polygon intersection) is a separate scope. The `where` clause handles proximity via `within_box()` for agents who know SoQL; a dedicated geo tool can be added later. |
| App tools | Excluded | No MCP Apps-capable client in scope; standard tools cover all workflows. |
