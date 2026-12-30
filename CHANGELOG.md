# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.8.1](changelog/0.8.x/0.8.1.md) — 2026-12-29

Search portals by place, check dataset provenance and request up to 300,000 rows for a canvas extract.

## [0.8.0](changelog/0.8.x/0.8.0.md) — 2026-12-28 · ⚠️ Breaking

European Discovery catalog fallback, 61 live portals, asset URLs and view queries, DataCanvas column renaming and canvas_offset, headerless type fallback, and tighter DuckDB SQL gating.

## [0.7.1](changelog/0.7.x/0.7.1.md) — 2026-12-21

Dataset metadata now includes publisher attribution and portal-specific coverage and refresh details when available.

## [0.7.0](changelog/0.7.x/0.7.0.md) — 2026-11-08 · ⚠️ Breaking

Alias dataset IDs resolve with a canonical_dataset_id, soql_error names the columns and casts behind a type mismatch, and stories report the tables they embed. socrata_dataframe_query now refuses any alias, CTE, column, or table name spelled like a DuckDB metadata view.

## [0.6.1](changelog/0.6.x/0.6.1.md) — 2026-11-03

Search results report each asset's type and parent datasets, dataset records report the asset type, socrata_query_dataset takes stage: false to skip canvas staging, and bad environment values stop startup with the banner.

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-10-30 · ⚠️ Breaking

Every upstream request a tool call makes now shares one 50-second deadline, so a slow portal fails the call retryably instead of holding it open, and large queries count, stage, and page accurately.

## [0.5.1](changelog/0.5.x/0.5.1.md) — 2026-10-28

Publishes the Socrata guide and framework maintenance with accurate discovery search echo notes.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-10-28

Adds the Socrata analysis guide over MCP, preserves SDK runtime modules in desktop bundles, and updates the framework to 0.13.18.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-10-24 · ⚠️ Breaking

Query recovery and canvas staging

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-10-03

New opt-in socrata_dataframe_drop removes a staged DataCanvas canvas or one table on it. mcp-ts-core 0.13.7–0.13.11 add the request id to error responses, repairs stringified-object and integer-for-string arguments, and keeps stack traces and request context out of client error data.

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-09-22

socrata_query_dataset spills stage a typed schema and name their table, assembled_query includes $offset, and content[] renders upstream descriptions and executed SQL in full.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-09-22 · ⚠️ Breaking

socrata_find_datasets column_names now returns SoQL field names instead of display labels; upstream failures from non-Socrata hosts, cross-portal dataset IDs, and federated portal catalogs are now classified instead of falling through as generic errors.

## [0.1.16](changelog/0.1.x/0.1.16.md) — 2026-09-20

mcp-ts-core ^0.13.6: canvas_id is validated as a minted token at the argument level, tool errors close with a reason/retryable suffix, and Socrata HTTP errors drop the request URL from client-facing data. The dev skill tree moves to framework-skills/.

## [0.1.15](changelog/0.1.x/0.1.15.md) — 2026-08-22

MCP SDK v2 compatibility, explicit stateless HTTP serving, resource response schemas, and mcp-ts-core ^0.12.3

## [0.1.14](changelog/0.1.x/0.1.14.md) — 2026-07-10

socrata_find_datasets now returns datasets behind Discovery domain aliases (#21); an invalid SOCRATA_APP_TOKEN degrades to keyless instead of failing every call (#23)

## [0.1.13](changelog/0.1.x/0.1.13.md) — 2026-07-10

Full content[] rendering (#19), bounded paginated canvas spillover (#20), and sql_rejected contract parity (#22); mcp-ts-core ^0.10.14, supply-chain hardening

## [0.1.12](changelog/0.1.x/0.1.12.md) — 2026-07-04

DuckDB bundled as a regular dependency, and a refreshed 40-portal catalog with only live Discovery members

## [0.1.11](changelog/0.1.x/0.1.11.md) — 2026-07-04

Real per-portal dataset counts, derived row_count with provenance, and upstream-text framing across tool and resource output

## [0.1.10](changelog/0.1.x/0.1.10.md) — 2026-07-04 · 🛡️ Security

Five bug fixes (SoQL error classification, invalid app-token detection, grouped total_count, DataCanvas reachability, computed-region spillover); mcp-ts-core ^0.10.9 → ^0.10.10; vite/hono/js-yaml security advisories cleared

## [0.1.9](changelog/0.1.x/0.1.9.md) — 2026-06-20

mcp-ts-core ^0.10.6 → ^0.10.9 maintenance: devcheck dependency-specifier guard + plugin-manifest packaging checks, fresh-scaffold devcheck guards, re-synced scripts and skills

## [0.1.8](changelog/0.1.x/0.1.8.md) — 2026-06-12

Truncation disclosure on socrata_query_dataset and socrata_dataframe_query, SQL system-catalog denial, explicit server identity; @cyanheads/mcp-ts-core ^0.9.21 → ^0.10.6

## [0.1.7](changelog/0.1.x/0.1.7.md) — 2026-06-04

socrata_dataframe_describe and socrata_dataframe_query: canvas_not_found error contract now fires when canvas.acquire throws NotFound on an unknown canvas_id

## [0.1.6](changelog/0.1.x/0.1.6.md) — 2026-06-02

mcp-ts-core ^0.9.21: per-request log context fix, secret stripping from error messages, withRetry fail-fast on non-retryable errors; README client-config key renamed; skills sync

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-05-30

Enrichment adoption: query/filter echoes, true result totals, and empty-result guidance in a typed enrichment block; removed unreachable no_results error; structuredContent key renames

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-05-28

mcp-ts-core ^0.9.7 → ^0.9.13: HTTP body cap (413), session-init gate, quieter 401/403/400/404 logs, GET /mcp keywords; error-code reclassifications; dep refresh

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-05-23

Add hosted server endpoint — remotes block in server.json, public URL in README

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-05-23

Description alignment, manifest fixes, package.json standardization (bun run scripts, funding block)

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-05-23

0.1.1 — initial public release of socrata-mcp-server: 6 tools, 2 resources, 1 prompt for querying 200+ Socrata government open-data portals via the SODA 2.1 and Discovery APIs

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-05-23

Initial release — Socrata SODA 2.1 and Discovery API server with 6 tools, 2 resources, and 1 prompt
