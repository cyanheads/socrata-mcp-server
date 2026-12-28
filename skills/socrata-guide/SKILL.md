---
name: socrata-guide
description: Investigate civic data with socrata_* tools, check dataset coverage, and choose upstream SoQL or staged DuckDB analysis. Use for government open-data questions involving absence claims, trends, conditional aggregates, or comparisons across datasets.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.0.5"
---

## Scope

Use Socrata for public government datasets served through SODA 2.1. Discovery also lists maps, charts, files, stories, and external links; each search result's `asset_type` says which it is, and only `dataset` and `filter` assets answer with rows. For row analysis of a map, chart, or story, query a table its `parent_dataset_ids` names; for a `file`, `href`, `federated_href`, or `story` asset, call `socrata_get_dataset` for its portal `url` and any `file` download link or `external_urls` (`not_tabular` points to parent tables and `socrata_get_dataset`). For a `filter` view, `socrata_get_dataset` also exposes `view_query` when the portal publishes its saved query. The tools do not edit portal data.

## Identifiers

Keep the portal and dataset identity from a discovery result together through analysis. `socrata_get_dataset` supplies the typed API field names (plus `view_query` on filtered views, portal `url`, `file`, and `external_urls` where present); a staged query supplies a separate canvas token, table name, starting `canvas_offset`, and any `canvas_renamed_columns`. Use the returned identifiers rather than deriving local table or column names.

## Gates

- Before concluding that a jurisdiction has no data, search datasets beyond the curated portal list. An empty portal-name search establishes only that no entry in that list matched. Unscoped `socrata_find_datasets` searches query the US Discovery catalog only — pass `domain` to discover European Socrata portals (and any unlisted portal directly). Broaden restrictive category and tag filters before treating an empty dataset search as evidence of absence. Category and tag filters match one portal's own vocabulary, so they work only with `domain`; search across portals with `query`.
- Before filtering a category, inspect its actual values with a grouped count. A neighborhood, status, or agency name in the question need not match the dataset's vocabulary.
- Before reporting a population total, distinguish approximate cached metadata counts, matching source rows, returned groups, and staged rows. A query's `total_count` counts what its rows count: matching source rows for a plain query, groups for a grouped query, distinct values for a distinct select. It is reported when more rows match than the response holds; a truncated response without one means the count failed, so more rows may match than it shows.
- Before treating a canvas statistic as a whole-dataset statistic, establish that the staged copy covers the intended population. `canvas_offset` reports where the staged copy started (rerun with `offset` `0` to stage from the start when positive), and it stops at 50,000 matching result rows from that offset. Prefer upstream SoQL aggregation when the population exceeds the copy or its coverage is unknown.
- Before writing DuckDB SQL against a staged table, check `canvas_renamed_columns` (or `socrata_dataframe_describe`) for any SODA columns renamed for DuckDB SQL (`group` → `group_`, `:id` → `_id`).
- Before joining datasets, establish each table's record granularity, shared key meaning, time window, and units from metadata and observed values. Matching column names alone do not establish a valid join.
- Before staging another query into an existing canvas, account for replacement: a spill under a table name the canvas already holds replaces that table, including when the filter or offset changes. The default name derives from the dataset ID and omits the portal, so another spill of the same dataset, or the same dataset ID from another portal, collides. The response reports a replacement and the earlier row count; read it before relying on a table. Give each extract its own `table_name` with the same `canvas_id`, or use separate canvases; these tools cannot join across canvases. Pick a name such as `crimes_2024` that SQL can reference. A DuckDB catalog name such as `pg_tables` prevents staging even when the portal returns rows.

## Workflows

### Totals, distributions, and trends

Check `attribution` and `attribution_link` for the publisher. Look in `custom_metadata` for a suggested citation, update schedule and coverage period. Each portal chooses its own labels. A refresh date alone cannot establish coverage. Check the earliest and latest observations and look for gaps before reporting a trend.

Resolve the dataset's time and category fields, check category values, then aggregate on the portal with SoQL to cover the matching population.

For conditional totals, use SoQL's `case(condition, value, true, fallback)` form rather than SQL `CASE WHEN`. See [query syntax](references/query-syntax.md) before translating between engines.

### Local analysis and comparisons

A successful spill returns a `canvas_id` and `table_name`. Call `socrata_dataframe_describe` with it for the staged table and column names before writing SQL, then `socrata_dataframe_query` with a read-only query. Pass the same `canvas_id` back to stage further results beside the first; the tables expire with the canvas. For a quick look at a few rows, pass `stage: false`: the call returns the page alone and stages nothing, leaving any canvas you pass untouched.

Use that shared canvas for different datasets with distinct IDs after checking the join and coverage gates. Describe it after staging each dataset to confirm both tables remain. A successful inline response without a canvas token supplies no staged table to query.

For multiple filtered extracts of one dataset, either stage a common source extract once and express the comparisons in DuckDB SQL, provided that extract covers the required population, or stage each filtered extract under its own `table_name` on the same `canvas_id` and compare the tables in SQL. Otherwise compute each statistic upstream in SoQL. A repeated spill under the same name does not append pages or preserve the earlier version. If staging fails or runs out of time, the response still carries its inline rows, no `canvas_id`, and a notice saying nothing was staged.

### Empty results

A successful zero-row query establishes only that its filters matched no returned rows. Text filters with `=` and `contains()` in `where` are case-sensitive — use `caseless_eq` or `caseless_contains` to match case-insensitively, or check stored values with a grouped count. Recheck vocabulary, time coverage, and filters before generalizing. A discovery miss or an API/domain failure is not a zero-row observation.

## References

- [SoQL and DuckDB query syntax](references/query-syntax.md): conditional aggregates, case-insensitive filters, unique-order paging, and staged column types.
