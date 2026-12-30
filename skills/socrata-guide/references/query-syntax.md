# SoQL and DuckDB query syntax

Use SoQL in `socrata_query_dataset` and DuckDB SQL in `socrata_dataframe_query`. The engines operate on different populations: SoQL queries the portal; DuckDB queries only the staged tables on one canvas.

The examples below use illustrative fields `status` and `event_date` and a text value `Closed`. Substitute API fields, types, and observed values from the selected dataset. In DuckDB examples, replace `staged_table` with the table returned by the query and confirmed by describe.

| Task | Portal SoQL | Local DuckDB SQL |
|:-----|:------------|:-----------------|
| Count all matching records | Select expression: `count(*) as n` | `SELECT count(*) AS n FROM staged_table` |
| Count by category | Select expression: `status, count(*) as n`; group expression: `status`; order expression: `n DESC, status` | `SELECT status, count(*) AS n FROM staged_table GROUP BY status ORDER BY n DESC, status` |
| Count a condition | Select expression: `sum(case(status = 'Closed', 1, true, 0)) as closed_count` | `SELECT sum(CASE WHEN status = 'Closed' THEN 1 ELSE 0 END) AS closed_count FROM staged_table` |

Supply clause expressions to the portal tool without `SELECT`, `WHERE`, `GROUP BY`, `HAVING`, or `ORDER BY` keywords. Supply a complete read-only `SELECT` statement to the dataframe tool. A SoQL expression copied into DuckDB, or SQL `CASE WHEN` copied into SoQL, is not a portable query.

In portal `where` clauses, `=` and `contains()` text comparisons are case-sensitive; use `caseless_eq(col, 'value')` or `caseless_contains(col, 'value')` to match case-insensitively. Escape embedded apostrophes inside single-quoted literals by doubling them (e.g., `dba = 'WENDY''S'`).

For a substring, replace `search` with `where` using `caseless_contains(col, 'value')`. Keeping `search` would still require the token match. Try both spellings of an accented name.

For grouped portal queries, every non-aggregated expression in `select` and `order` must appear in `group` (omitting `select` expands to `SELECT *`). Aggregate functions (`count(*)`, `sum()`, etc.) belong in `select`, `having`, and grouped `order` — not in `where`; filter on aggregates in `having` alongside `group`.

SODA breaks sort ties arbitrarily per request, so keep one unique `order` across `offset` pages: append `:id` for plain rows where available, include all grouping expressions for grouped queries (e.g., `n DESC, status` — `:id` fails on grouped queries), or include all distinct projected values for `SELECT DISTINCT` (`:id` and unprojected columns fail on `DISTINCT`). Restart at `offset` `0` if adding or changing `order`; even with a unique order, live updates can still shift pages between requests.

SODA returns numbers as strings. Portal comparisons still use the column's declared type. For a `calendar_date` field (reported as `floating_timestamp` in row headers), use a quoted ISO date such as `event_date >= '2026-10-01'`. Casting the field to text makes the comparison lexical. If several columns appear in a type mismatch, check each comparison against its field type.

On a staged table, inspect the actual DuckDB types with `socrata_dataframe_describe`. SODA `number` fields stage as `DOUBLE` when type metadata is available and every non-null value parses as a finite number; wide headerless projections or `number` columns with non-numeric cells stay `VARCHAR` — use `TRY_CAST(col AS DOUBLE)` in SQL. Timestamps remain `VARCHAR`; compare a staged timestamp with `CAST(event_date AS TIMESTAMP)` to keep the floating timestamp's wall-clock value. SODA columns with reserved SQL keywords (`group` → `group_`), blocked catalog names (`pg_tables` → `pg_tables_`), system names (`:id` → `_id`), non-identifier characters, lengths over 63, or case-insensitive collisions are renamed deterministically and listed in `canvas_renamed_columns`. Metadata determines collision order when present. Without it, the same set of observed keys gives the same mapping, but an all-null field can disappear from a different extract.

To restrict a local timestamp window, after checking the staged field and its values:

```sql
SELECT count(*) AS n
FROM staged_table
WHERE CAST(event_date AS TIMESTAMP) >= TIMESTAMP '2023-01-01 00:00:00'
  AND CAST(event_date AS TIMESTAMP) < TIMESTAMP '2024-01-01 00:00:00'
```

The half-open interval includes the starting boundary and excludes the next period's boundary. It does not establish that the staged table contains the entire period.
