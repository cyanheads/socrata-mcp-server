/**
 * @fileoverview SoQL query execution tool for Socrata datasets.
 * @module mcp-server/tools/definitions/query-dataset.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import {
  assertNoSystemCatalogs,
  assertValidIdentifier,
  CANVAS_IDENTIFIER_REGEX,
  CanvasIdSchema,
  type ColumnSchema,
  inferSchemaFromRows,
  SQL_GATE_REASONS,
} from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdown } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { DatasetIdSchema } from '@/mcp-server/dataset-id-schema.js';
import { cappedLimit } from '@/mcp-server/tools/capped-limit.js';
import { codeEcho } from '@/mcp-server/tools/code-echo.js';
import {
  escapeTableCell,
  fencedJson,
  inlineUpstream,
  tableCell,
} from '@/mcp-server/tools/upstream-text.js';
import { getCanvas } from '@/services/canvas-accessor.js';
import { getSocrataService } from '@/services/socrata/socrata-service.js';
import type { ReferencedColumn } from '@/services/socrata/soql-columns.js';
import {
  COMPUTED_REGION_PREFIX,
  QUERY_LIMIT_CAP,
  type QueryResult,
} from '@/services/socrata/types.js';

const INLINE_LIMIT_CEILING = 50_000;
const DEFAULT_STAGE_LIMIT = 50_000;
const MAX_STAGE_LIMIT = 300_000;

function rowQuantity(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? 'row' : 'rows'}`;
}

/** Expand beyond the default only with a known page width. Sparse row keys undercount it. */
function stagingLimit(requested: number, fieldCount: number | undefined): number {
  const byWidth =
    fieldCount === undefined ? DEFAULT_STAGE_LIMIT : Math.floor(2_000_000 / fieldCount);
  return Math.min(requested, Math.max(DEFAULT_STAGE_LIMIT, byWidth));
}

/** How both `limit` modes state unique-order paging rules and the live-data caveat. */
const LIMIT_PAGING =
  'Use with offset and one unique order for pagination (:id for plain rows where available, all grouping expressions for grouped queries, or all distinct projected values for SELECT DISTINCT; live updates can still shift pages).';

/** When a spill fires, as both `limit` describes state it. */
const LIMIT_SPILL =
  'When the server has a canvas and more rows match past a full page, up to stage_limit matching rows (default 50,000) starting at offset are staged on it whatever the limit — pass offset 0 to stage from the start, a small limit (e.g. 10) to stage a large match without a large inline page, or stage false to return the page without staging.';

/**
 * Paging stability guidance appended whenever a notice recommends `offset`
 * paging. SODA breaks sort ties arbitrarily per request and cannot have `:id`
 * appended unconditionally (400 on grouped/aggregate queries, 500 on DISTINCT).
 */
const UNIQUE_ORDER_PAGING =
  'Keep one unique order across offset pages (tie-break with :id for plain rows where available, all grouping expressions for grouped queries, or all distinct projected values for SELECT DISTINCT; restart at offset 0 if adding or changing order, and note live updates can still shift pages).';

/**
 * Whether the canvas registers `name` as a table or column identifier: its
 * identifier check, which also refuses bare SQL keywords (select, order, …)
 * from a list it does not export.
 */
function canvasAcceptsIdentifier(name: string, kind: 'table' | 'column'): boolean {
  try {
    assertValidIdentifier(name, kind);
    return true;
  } catch {
    return false;
  }
}

/** Apply the same SQL gate to a spill and to advice on how to trigger one. */
function isCatalogName(name: string): boolean {
  try {
    assertNoSystemCatalogs(name);
    return false;
  } catch (err) {
    if (err instanceof McpError && err.data?.reason === SQL_GATE_REASONS.systemCatalogAccess) {
      return true;
    }
    throw err;
  }
}

/**
 * The notice sentence for a spill that staged nothing. A staging request the
 * call's deadline cut off gets the query shapes that stage faster; any other
 * failure names its class — the `data.reason`, else the error code.
 */
function notStagedNotice(err: unknown): string {
  if (!(err instanceof McpError)) return 'The matching rows were not staged on the canvas.';
  const reason = err.data?.reason;
  if (reason === 'retry_deadline_exceeded') {
    return "The matching rows were not staged on the canvas within the call's 50-second time limit; a narrower where, or no order, stages faster.";
  }
  return `The matching rows were not staged on the canvas (${typeof reason === 'string' ? reason : JsonRpcErrorCode[err.code]}).`;
}

/** Max length of a DuckDB / DataCanvas identifier. */
const MAX_IDENTIFIER_LEN = 63;

/** Linear-time character-class replacement for characters outside `[A-Za-z0-9_]`. */
const NON_IDENTIFIER_CHARS = /[^A-Za-z0-9_]+/g;

/** One column renamed during canvas staging so it registers and queries cleanly. */
interface CanvasRenamedColumn {
  canvas_name: string;
  field_name: string;
}

/**
 * DuckDB 2.0 `reserved` SQL keywords omitted from `@cyanheads/mcp-ts-core`'s
 * courtesy `RESERVED_IDENTIFIERS` guard, plus `current_schema` (the bareword
 * refused unqualified by `DENIED_BARE_KEYWORDS`). Renaming these alongside
 * `assertValidIdentifier` ensures every staged column queries unquoted under
 * `denySystemCatalogs: true`.
 */
const DUCKDB_RESERVED_COLUMNS = new Set([
  'analyse',
  'analyze',
  'any',
  'array',
  'asc',
  'asymmetric',
  'both',
  'cast',
  'check',
  'collate',
  'column',
  'constraint',
  'create',
  'current_schema',
  'default',
  'deferrable',
  'desc',
  'describe',
  'do',
  'fetch',
  'for',
  'foreign',
  'in',
  'initially',
  'into',
  'lambda',
  'lateral',
  'leading',
  'only',
  'pivot',
  'pivot_longer',
  'pivot_wider',
  'placing',
  'primary',
  'qualify',
  'references',
  'returning',
  'show',
  'some',
  'summarize',
  'symmetric',
  'table',
  'to',
  'trailing',
  'unique',
  'unpivot',
  'variadic',
  'window',
]);

/**
 * Whether `name` can be staged and queried unquoted under `denySystemCatalogs: true`:
 * valid canvas column identifier, not a DuckDB reserved keyword or denied bareword,
 * and not blocked by the system-catalog text scan.
 */
function isUsableCanvasColumn(name: string): boolean {
  return (
    canvasAcceptsIdentifier(name, 'column') &&
    !DUCKDB_RESERVED_COLUMNS.has(name.toLowerCase()) &&
    !isCatalogName(name)
  );
}

/**
 * Pass 2 of deterministic column naming: sanitize `original` to ASCII identifier
 * chars (fallback `'col'`, leading digit prefixed with `_`, capped at 63 chars),
 * then pick the first case-insensitively free usable name — stem itself when
 * usable and free (`:id` → `_id`), trailing `_` when the stem itself is blocked
 * (`group` → `group_`, `pg_tables` → `pg_tables_`), else `_2`, `_3`, … fitted
 * within 63 chars.
 */
function pickCanvasColumnName(original: string, usedLower: Set<string>): string {
  let stem = /[A-Za-z0-9_]/.test(original) ? original.replace(NON_IDENTIFIER_CHARS, '_') : 'col';
  if (/^[0-9]/.test(stem)) stem = `_${stem}`;
  stem = stem.slice(0, MAX_IDENTIFIER_LEN);

  const claim = (candidate: string): string | undefined => {
    const lower = candidate.toLowerCase();
    if (!usedLower.has(lower) && isUsableCanvasColumn(candidate)) {
      usedLower.add(lower);
      return candidate;
    }
    return;
  };

  const direct = claim(stem);
  if (direct) return direct;

  if (!isUsableCanvasColumn(stem)) {
    const suffixed = claim(`${stem.slice(0, MAX_IDENTIFIER_LEN - 1)}_`);
    if (suffixed) return suffixed;
  }

  for (let n = 2; ; n++) {
    const suffix = `_${n}`;
    const candidate = claim(`${stem.slice(0, MAX_IDENTIFIER_LEN - suffix.length)}${suffix}`);
    if (candidate) return candidate;
  }
}

/** True when `value` parses as a finite IEEE-754 double (matching DuckDB `DOUBLE` without NaN/Inf). */
function isFiniteDoubleValue(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 && Number.isFinite(Number(trimmed));
  }
  return false;
}

/** True when every non-null/non-undefined cell in `column` parses as a finite double. */
function allFiniteDoubles(rows: Record<string, unknown>[], column: string): boolean {
  for (const row of rows) {
    if (!Object.hasOwn(row, column)) continue;
    const value = row[column];
    if (value == null) continue;
    if (!isFiniteDoubleValue(value)) return false;
  }
  return true;
}

interface StagingPlan {
  keptTextNumbers: string[];
  renamedColumns: CanvasRenamedColumn[];
  rows: Record<string, unknown>[];
  schema: ColumnSchema[];
}

/**
 * Prepare staged rows, column renames, and explicit schema for a spill, or
 * `undefined` when no stageable columns remain. Excludes only
 * `:@computed_region_*` (explicitly selected `:id`, `:updated_at`, etc. stay
 * and map to safe canvas names), keeps usable original names in Pass 1 before
 * assigning sanitized/deduplicated names in Pass 2, and resolves SODA `number`
 * → `DOUBLE` by original `field_name` only when every non-null value parses as
 * a finite double (keeping all-null `number` columns as `DOUBLE`).
 * `floating_timestamp` stays VARCHAR so `CAST(col AS TIMESTAMP)` preserves
 * wall-clock time.
 */
function buildStagingPlan(
  staged: Record<string, unknown>[],
  fieldTypes: ReadonlyMap<string, string> | undefined,
): StagingPlan | undefined {
  if (staged.length === 0) return;

  const observed = new Set<string>();
  for (const row of staged) {
    for (const key of Object.keys(row)) {
      if (!key.startsWith(COMPUTED_REGION_PREFIX)) observed.add(key);
    }
  }
  // SODA omits nulls. A different sort or offset must not let the first non-null
  // value decide which colliding field gets the unsuffixed name.
  const originals: string[] = [];
  if (fieldTypes) {
    for (const key of fieldTypes.keys()) {
      if (observed.delete(key) || !key.startsWith(':')) originals.push(key);
    }
  }
  for (const key of [...observed].sort()) originals.push(key);
  if (originals.length === 0) return;

  // Pass 1: preserve usable original names (case-insensitively unique) first.
  const originalToCanvas = new Map<string, string>();
  const usedLower = new Set<string>();
  for (const orig of originals) {
    const lower = orig.toLowerCase();
    if (!usedLower.has(lower) && isUsableCanvasColumn(orig)) {
      usedLower.add(lower);
      originalToCanvas.set(orig, orig);
    }
  }
  // Pass 2: sanitize and disambiguate remaining names in original column order.
  const renamedColumns: CanvasRenamedColumn[] = [];
  const canvasToOriginal = new Map<string, string>();
  for (const orig of originals) {
    let canvasName = originalToCanvas.get(orig);
    if (canvasName === undefined) {
      canvasName = pickCanvasColumnName(orig, usedLower);
      originalToCanvas.set(orig, canvasName);
      renamedColumns.push({ field_name: orig, canvas_name: canvasName });
    }
    canvasToOriginal.set(canvasName, orig);
  }

  // Strip `:@computed_region_*` and remap renamed keys; untouched rows keep identity.
  const rows = staged.map((row) => {
    const keys = Object.keys(row);
    const needsTransform = keys.some(
      (k) => k.startsWith(COMPUTED_REGION_PREFIX) || originalToCanvas.get(k) !== k,
    );
    if (!needsTransform) return row;
    const entries: [string, unknown][] = [];
    for (const k of keys) {
      if (k.startsWith(COMPUTED_REGION_PREFIX)) continue;
      const mapped = originalToCanvas.get(k);
      if (mapped !== undefined) entries.push([mapped, row[k]]);
    }
    return Object.fromEntries(entries);
  });

  const inferred = inferSchemaFromRows(rows);
  const inferredNames = new Set(inferred.map((c) => c.name));
  const fieldTypeOnly: ColumnSchema[] = [];
  for (const canvasName of canvasToOriginal.keys()) {
    if (!inferredNames.has(canvasName)) {
      fieldTypeOnly.push({ name: canvasName, type: 'VARCHAR', nullable: true });
    }
  }

  if (!fieldTypes) {
    return { rows, schema: [...inferred, ...fieldTypeOnly], renamedColumns, keptTextNumbers: [] };
  }

  const keptTextNumbers: string[] = [];
  const schema = [...inferred, ...fieldTypeOnly].map((col): ColumnSchema => {
    const orig = canvasToOriginal.get(col.name) ?? col.name;
    if (fieldTypes.get(orig) !== 'number') return col;
    if (allFiniteDoubles(rows, col.name)) return { ...col, type: 'DOUBLE' };
    keptTextNumbers.push(col.name);
    return col;
  });

  return { rows, schema, renamedColumns, keptTextNumbers };
}

/** Format a SODA field name as safe inline Markdown for `format()` and `notice`. */
function renderFieldNameInline(fieldName: string, singleLine: boolean): string {
  if (fieldName === '') return '""';
  if (singleLine) {
    const cleaned = inlineUpstream(fieldName, 80);
    return cleaned
      ? markdown().inlineCode(cleaned).build()
      : markdown().inlineCode(JSON.stringify(fieldName)).build();
  }
  if (/[\r\n]/.test(fieldName)) return escapeTableCell(fieldName);
  return markdown().inlineCode(fieldName).build();
}

/** Concise notice sentence disclosing columns renamed during staging; empty when none. */
function renamedColumnsNotice(renamed: readonly CanvasRenamedColumn[]): string {
  if (renamed.length === 0) return '';
  const preview = renamed
    .slice(0, 5)
    .map((c) => `${renderFieldNameInline(c.field_name, true)} → \`${c.canvas_name}\``);
  const more = renamed.length > 5 ? ` and ${renamed.length - 5} more` : '';
  const noun = renamed.length === 1 ? 'column was' : 'columns were';
  return ` ${renamed.length} ${noun} renamed for canvas SQL (${preview.join(', ')}${more}; see canvas_renamed_columns).`;
}

/** Concise notice sentence when staged numeric columns stayed inferred (`TRY_CAST`); empty when all resolved cleanly. */
function unresolvedTypesNotice(
  unresolvedFieldTypes: boolean,
  keptTextNumbers: readonly string[],
): string {
  if (unresolvedFieldTypes) {
    return ' SODA omitted column type headers, so staged columns use inferred types: numeric strings may be VARCHAR (use TRY_CAST(col AS DOUBLE) in SQL) and all-null columns are omitted.';
  }
  if (keptTextNumbers.length === 0) return '';
  const preview = keptTextNumbers.slice(0, 5).map((c) => `\`${c}\``);
  const more = keptTextNumbers.length > 5 ? ` and ${keptTextNumbers.length - 5} more` : '';
  const noun = keptTextNumbers.length === 1 ? 'Column' : 'Columns';
  const verb = keptTextNumbers.length === 1 ? 'contains' : 'contain';
  return ` ${noun} ${preview.join(', ')}${more} ${verb} non-numeric values and could not be staged as DOUBLE (check socrata_dataframe_describe and use TRY_CAST(col AS DOUBLE) in SQL).`;
}

/**
 * A throw-site recovery hint, with the values in it the caller sends back
 * verbatim — field names and casts — which `content[]` renders as code.
 */
interface Recovery {
  hint: string;
  literals?: string[];
}

/** The SoQL cast targets a type-mismatch hint names, each written `<column>::<type>`. */
const CAST_TYPES = ['number', 'text', 'floating_timestamp'] as const;

const AND_LIST = new Intl.ListFormat('en', { type: 'conjunction' });
const OR_LIST = new Intl.ListFormat('en', { type: 'disjunction' });

/** The quoting rule both type-mismatch hints state. */
const TYPE_RULES =
  "Text columns need single-quoted strings (year='2020'), and a quoted value matches only as stored; Number columns use bare literals (year=2020).";

const DATE_RULE =
  "Compare calendar_date or floating_timestamp columns with single-quoted ISO dates such as '2026-10-01'.";
const FIXED_RULE =
  "For fixed_timestamp use a quoted timestamp with a time zone such as '2026-10-01T00:00:00Z'.";

/** References are in header order. Only a single reference warrants a field-specific example. */
function typeMismatchRecovery(referenced: readonly ReferencedColumn[]): Recovery {
  const named = referenced.map((c) => ({
    name: inlineUpstream(c.field_name, 80),
    type: inlineUpstream(c.type, 40),
  }));
  const lead =
    named.length > 0
      ? `The query names ${AND_LIST.format(named.map((c) => `${c.name} (${c.type})`))}.`
      : 'An operator or function got a value of the wrong type. Check data_type with socrata_get_dataset:';
  const literals = named.map((c) => c.name);
  const date = named.some((c) => c.type === 'calendar_date' || c.type === 'floating_timestamp');
  const fixed = named.some((c) => c.type === 'fixed_timestamp');
  if (named.length > 1) {
    return {
      hint: `${lead} Check each comparison or function argument. ${TYPE_RULES}${date ? ` ${DATE_RULE}` : ''}${fixed ? ` ${FIXED_RULE}` : ''}`,
      literals,
    };
  }
  const field = named[0];
  if (field && (date || fixed)) {
    const example = `${field.name} >= '${fixed ? '2026-10-01T00:00:00Z' : '2026-10-01'}'`;
    return {
      hint: `${lead} Compare against a single-quoted ISO ${fixed ? 'timestamp with a time zone' : 'date'}, e.g. ${example}.`,
      literals: [...literals, example],
    };
  }
  // A cast to the column's own type repeats the mismatch.
  const casts = CAST_TYPES.filter((type) => type !== field?.type).map(
    (type) => `${field?.name ?? 'col'}::${type}`,
  );
  return {
    hint: `${lead} ${TYPE_RULES}${field ? '' : ` ${DATE_RULE} ${FIXED_RULE}`} To use a column as another type, cast it: ${OR_LIST.format(casts)}.`,
    literals: [...literals, ...casts],
  };
}

/**
 * Recovery for a `soql_error`, chosen by the upstream Socrata error code: a
 * parse error, an unknown identifier, an unknown function, a type mismatch,
 * an ungrouped column, and an aggregate in an ungrouped context each have a
 * different fix. A type mismatch names the columns the query references and
 * their types, and an unknown column the field names that resemble it, when
 * the service read them (`data.referenced_columns`, `data.similar_columns`).
 * Undefined for codes without a specific fix — the caller falls back to the
 * declared generic recovery.
 */
function soqlRecovery(data: Record<string, unknown>): Recovery | undefined {
  const { socrataCode, column, referenced_columns: referenced, similar_columns: similar } = data;
  switch (socrataCode) {
    case 'query.compiler.malformed':
      return {
        hint: "Reference columns by API field name — field_name from socrata_get_dataset (cuisine_description, not \"CUISINE DESCRIPTION\"); a display label containing a space does not parse. Check quoting: text values take closed single quotes (boro='Manhattan'), with embedded apostrophes doubled (dba='WENDY''S'). Omit clause keywords (SELECT, WHERE, GROUP BY, HAVING, ORDER BY) — pass only the expression for each parameter.",
        literals: ["boro='Manhattan'", "dba='WENDY''S'"],
      };
    case 'query.soql.no-such-column': {
      const token = typeof column === 'string' && column ? inlineUpstream(column, 80) : undefined;
      if (!token) {
        return {
          hint: "An identifier is not a column. Use API field names (field_name from socrata_get_dataset), and single-quote text values (boro='Manhattan') so they are not read as column names.",
        };
      }
      if (Array.isArray(similar) && similar.length > 0) {
        const names = similar.map((name) => inlineUpstream(String(name), 80));
        return {
          hint: `"${token}" is not a column. Similar field names: ${names.join(', ')}. If it is a text value, single-quote it ('${token}').`,
          literals: names,
        };
      }
      return {
        hint: `"${token}" is not a column. If it names a column, use its API field_name from socrata_get_dataset; if it is a text value, single-quote it ('${token}').`,
      };
    }
    case 'query.soql.type-mismatch':
      return typeMismatchRecovery(
        Array.isArray(referenced) ? (referenced as ReferencedColumn[]) : [],
      );
    case 'query.soql.no-such-function':
      return {
        hint: 'SoQL has no function by that name. A cast is written col::type, such as col::number, not as a function. The functions SoQL supports are listed at https://dev.socrata.com/docs/functions/.',
        literals: ['col::type', 'col::number'],
      };
    case 'query.soql.column-not-in-group-bys': {
      const token = typeof column === 'string' && column ? inlineUpstream(column, 80) : undefined;
      const lead = token
        ? `Column "${token}" is not in group or aggregated.`
        : 'A column in the query is not in group or aggregated.';
      return {
        hint: `${lead} Every non-aggregated expression in select and order must appear in group — omitting select expands to SELECT *. For example, pair select="boro, count(*) as n" with group="boro".`,
        literals: [
          ...(token ? [token] : []),
          'SELECT *',
          'select="boro, count(*) as n"',
          'group="boro"',
        ],
      };
    }
    case 'query.soql.aggregate-in-ungrouped-context':
      return {
        hint: 'Aggregate functions are allowed in select, having, and grouped order — not in where. To filter on an aggregate, move the condition to having with group (e.g. select="boro, count(*) as n", group="boro", having="count(*) > 1").',
        literals: ['select="boro, count(*) as n"', 'group="boro"', 'having="count(*) > 1"'],
      };
    default:
      return;
  }
}

const SEARCH_ADVICE = `Search ($q) matches tokens, including some numeric values. Case variants and some word forms can match, but partial words, accents and inflections can change results. Common stop words may be ignored. Try alternate spellings separately, or replace search with a substring filter on a text field, e.g. where="caseless_contains(dba_name, 'mcdon')". This ignores case but still distinguishes accents.`;

/** Conditional case-sensitivity guidance appended when a zero-row query filtered with `where`. */
const TEXT_CASE_ADVICE =
  '= and contains() are case-sensitive: check stored values with select="col, count(*) as n" and group="col", or use caseless_eq(col, \'value\') or caseless_contains(col, \'value\').';

/**
 * Clause-aware zero-row notice when offset is 0 (or an offset query had 0
 * total matches). Echoes supplied filters escaped for inline Markdown without
 * blaming syntax or inferring column types from quoted literals.
 */
function zeroRowNotice(
  datasetId: string,
  clauses: {
    where?: string | undefined;
    search?: string | undefined;
    having?: string | undefined;
  },
): string {
  const { where, search, having } = clauses;
  const filters: string[] = [];
  if (where) filters.push(`WHERE ${escapeMarkdownInline(where)}`);
  if (search) filters.push(`search "${escapeMarkdownInline(search)}"`);
  if (having) filters.push(`HAVING ${escapeMarkdownInline(having)}`);

  const lead = `No rows returned for dataset "${datasetId}"${filters.length > 0 ? ` with ${AND_LIST.format(filters)}` : ''}.`;
  if (filters.length === 0) return lead;

  if (filters.length === 1) {
    if (where) {
      return `${lead} Broaden where to match more rows. If filtering a text column, ${TEXT_CASE_ADVICE}`;
    }
    if (search) {
      return `${lead} ${SEARCH_ADVICE}`;
    }
    return `${lead} Relax or remove having to inspect the aggregated results.`;
  }

  const actions = ['Test the filters separately'];
  if (where) actions.push('broaden where');
  if (search) actions.push('try broader search terms');
  if (having) actions.push('relax having');
  const textHint = where ? ` If filtering a text column in where, ${TEXT_CASE_ADVICE}` : '';
  return `${lead} ${OR_LIST.format(actions)}.${textHint}${search ? ` ${SEARCH_ADVICE}` : ''}`;
}

/** Non-tabular asset types whose page URL, file download, or external links live on `socrata_get_dataset`. */
const GET_DATASET_DETAIL_BY_TYPE: Readonly<Record<string, string>> = {
  file: 'its portal page URL and file download link',
  href: 'its portal page URL and external links',
  federated_href: 'its portal page URL and external links',
  story: 'its portal page URL',
};

/**
 * Recovery for a `not_tabular` asset: names parent tables when the catalog
 * lists them, and directs callers to `socrata_get_dataset` for the portal page
 * URL and any file or external links on `file`, `href`, `federated_href`, and
 * `story` assets (preserving `only: "datasets"` guidance when there are no
 * parents). Undefined when neither applies — the caller falls back to the
 * declared recovery.
 */
function parentsRecovery(datasetId: string, data: Record<string, unknown>): Recovery | undefined {
  const { parent_dataset_ids: parents, asset_type: assetType, host } = data;
  const type = typeof assetType === 'string' ? inlineUpstream(assetType) : undefined;
  const asset = type ? `is ${/^[aeiou]/i.test(type) ? 'an' : 'a'} ${type}` : 'is';
  const domain = typeof host === 'string' && host ? host : undefined;
  const detail =
    type && Object.hasOwn(GET_DATASET_DETAIL_BY_TYPE, type)
      ? GET_DATASET_DETAIL_BY_TYPE[type]
      : undefined;
  const getDatasetCall =
    detail && domain
      ? `socrata_get_dataset with domain "${domain}" and dataset_id "${datasetId}" for ${detail}`
      : undefined;

  if (Array.isArray(parents) && parents.length > 0) {
    const target = parents.length === 1 ? 'that dataset_id' : 'one of those dataset_ids';
    const base = `${datasetId} ${asset} built on ${parents.join(', ')}; query ${target} on ${String(host)}`;
    return {
      hint: getDatasetCall ? `${base}, or call ${getDatasetCall}.` : `${base}.`,
    };
  }

  if (getDatasetCall) {
    return {
      hint: `${datasetId} ${asset}. Call ${getDatasetCall}, or find a queryable table with socrata_find_datasets using only: "datasets".`,
    };
  }
  return;
}

export const queryDataset = tool('socrata_query_dataset', {
  title: 'Query Dataset',
  description: `Execute a SoQL query against a dataset on any Socrata portal. Use search for token-based lookup, or combine select/where/group/having/order. Returns rows and the assembled SoQL string. Use the API field name (field_name from socrata_get_dataset, e.g. cuisine_description), never the display label. SODA 2.1 sends numbers as strings, so check data_type for WHERE quoting. Number columns use bare literals (year=2023), Text columns use single-quoted strings (year='2023'). ${DATE_RULE} ${FIXED_RULE} To enumerate distinct values, use select="col, count(*) as n" with group="col" and order="n DESC, col" (tie-breaking on the group column keeps offset pages stable). When the server has a canvas and more rows match past a full page, up to stage_limit matching rows (default 50,000) starting at offset spill to a DataCanvas table whatever the limit: list its columns with socrata_dataframe_describe, then run SQL with socrata_dataframe_query. Pass stage false to return the page alone, without staging.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    domain: z
      .string()
      .optional()
      .describe(
        'Portal the dataset lives on, as a bare hostname (e.g. data.cityofnewyork.us); URL forms like https://data.cityofnewyork.us/ are accepted and reduced to the host. Pass the domain from the same socrata_find_datasets result as dataset_id. Defaults to SOCRATA_DEFAULT_DOMAIN or data.seattle.gov, which is wrong for another portal’s ID.',
      ),
    dataset_id: DatasetIdSchema.describe(
      'Four-by-four dataset ID (e.g. kzjm-xkqj). IDs are portal-scoped: take it from socrata_find_datasets together with that result’s domain.',
    ),
    search: z.string().optional().describe(SEARCH_ADVICE),
    select: z
      .string()
      .optional()
      .describe(
        'SoQL SELECT clause — API field names (field_name from socrata_get_dataset, not display labels), aliases, aggregates: "state, sum(deaths) as total_deaths". Omit for all columns.',
      ),
    where: z
      .string()
      .optional()
      .describe(
        `SoQL WHERE clause over API field names (field_name from socrata_get_dataset). Check column data_type there first — Number columns: year=2023, Text columns: year='2023'. An unquoted text value is read as a column name. Text filters with = and contains() are case-sensitive; use caseless_eq(col, 'value') or caseless_contains(col, 'value') for case-insensitive matches. ${DATE_RULE} ${FIXED_RULE} Operators: =, !=, >, <, LIKE, IN(...), BETWEEN, IS NULL, starts_with(), contains(), caseless_eq(), caseless_contains(), AND, OR, NOT.`,
      ),
    group: z
      .string()
      .optional()
      .describe(
        'SoQL GROUP BY clause over API field names (field_name from socrata_get_dataset). Requires an aggregate function in select.',
      ),
    having: z
      .string()
      .optional()
      .describe('SoQL HAVING clause. Filters on aggregated results, e.g. count > 100.'),
    order: z
      .string()
      .optional()
      .describe(
        'SoQL ORDER BY clause over API field names or select aliases, e.g. "total_deaths DESC, state" or "date ASC, :id". SODA breaks sort ties arbitrarily per request, so keep one unique order across offset pages: append :id for plain rows where available, include all grouping expressions for grouped queries (e.g. "n DESC, col"), or include all distinct projected values for SELECT DISTINCT (:id and unprojected columns fail on DISTINCT, and :id fails on grouped queries). Even with a unique order, live updates can still shift pages between requests.',
      ),
    limit: cappedLimit({
      cap: QUERY_LIMIT_CAP,
      ceiling: INLINE_LIMIT_CEILING,
      defaultValue: 100,
      describe: (clamped) =>
        clamped
          ? `Max rows to return (1–50,000). One call returns at most 5,000 rows: a larger limit is served as 5,000, with a notice naming the offset that continues when more rows match. Default 100. ${LIMIT_PAGING} ${LIMIT_SPILL}`
          : `Max rows to return (1–5000). Default 100. ${LIMIT_PAGING} ${LIMIT_SPILL}`,
    }),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Row offset for pagination. Default 0. Keep one unique order across offset pages (:id for plain rows where available, all grouping expressions for grouped queries, or all distinct projected values for SELECT DISTINCT; live updates can still shift pages) — without one, SODA can repeat or skip tied rows. Canvas staging also starts at this offset, excluding earlier rows when offset is positive; pass 0 to stage from the start.',
      ),
    canvas_id: CanvasIdSchema.optional().describe(
      'Optional 10-char DataCanvas token from a prior socrata_query_dataset or socrata_dataframe_describe call. Omit on first call to mint a fresh canvas. Large result sets spill here automatically starting at offset unless stage is false.',
    ),
    /**
     * Mixed-case regex runs before lowercasing so tools/list admits mixed-case
     * input; blank "" on this read-only tool drops via blank_as_absent.
     */
    table_name: z
      .string()
      .regex(
        CANVAS_IDENTIFIER_REGEX,
        'table_name takes letters, digits, and underscores, starting with a letter or underscore, 63 characters at most: ^[a-z_][a-z0-9_]{0,62}$ once lowercased.',
      )
      .toLowerCase()
      .refine(
        (name) => !CANVAS_IDENTIFIER_REGEX.test(name) || canvasAcceptsIdentifier(name, 'table'),
        {
          error: (issue) =>
            `table_name "${String(issue.input)}" is a SQL keyword, which the canvas refuses as a table name. Choose another name, such as one for the extract (crimes_2025).`,
        },
      )
      .optional()
      .describe(
        'Name for the canvas table a spill stages: letters, digits, and underscores, starting with a letter or underscore, 63 characters at most; lowercased, and not a SQL keyword such as select or order. System catalog names such as pg_tables or information_schema skip staging and return the page with a notice. Defaults to a name derived from dataset_id (ijzp_q8t2_rows). A spill under a name the canvas already holds replaces that table, so give each extract its own name, with the same canvas_id, to keep several on one canvas.',
      ),
    stage_limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_STAGE_LIMIT)
      .default(DEFAULT_STAGE_LIMIT)
      .describe(
        'Maximum rows to stage in one request starting at offset (1–300,000, default 50,000). Independent of the inline limit and unused when no spill occurs. Above 50,000, the maximum is 2,000,000 divided by the page field count, rounded down, with a floor of 50,000. Unknown width keeps the 50,000 cap. Check canvas_stage_limit and canvas_row_count for the effective limit and rows staged.',
      ),
    stage: z
      .boolean()
      .default(true)
      .describe(
        'Stage the matching rows on a canvas when more rows match past this page and the server has a canvas. Default true. Pass false to return the page alone, skipping the staging request; canvas_id, table_name and stage_limit then go unused.',
      ),
  }),
  output: z.object({
    rows: z
      .array(z.record(z.string(), z.unknown()))
      .describe(
        'Result rows. SODA 2.1 sends numbers as strings, checkboxes can be booleans, and geo/location columns return nested objects. Use column schema from socrata_get_dataset for type context.',
      ),
    row_count: z.number().describe('Rows returned in this response.'),
    total_count: z
      .number()
      .optional()
      .describe(
        'Matching rows, groups or distinct values. Present when more rows match than this response contains and the total is known from a wider read or a recount. A full upstream page or an empty page past offset 0 triggers a recount bounded to 15 seconds.',
      ),
    assembled_query: z
      .string()
      .describe('SoQL clauses for the served page, even when a wider request supplied the rows.'),
    domain: z.string().describe('Portal hostname queried, normalized from the domain input.'),
    dataset_id: z.string().describe('Dataset ID queried.'),
    canvas_id: z
      .string()
      .optional()
      .describe(
        'DataCanvas token when results spilled. Pass to socrata_dataframe_query to run SQL over the staged rows in table_name — a bounded copy starting at canvas_offset (up to canvas_stage_limit rows, actual count in canvas_row_count), not the full set when canvas_offset is positive or total_count exceeds canvas_offset + canvas_row_count. Pass offset 0 to stage from the start, or page with offset using one unique order (:id for plain rows where available, all grouping expressions for grouped queries, or all distinct projected values for SELECT DISTINCT; live updates can still shift pages) to reach rows beyond it.',
      ),
    canvas_stage_limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_STAGE_LIMIT)
      .optional()
      .describe(
        'Effective row limit of the staging request after accounting for page width. Present only on a successful spill.',
      ),
    canvas_row_count: z
      .number()
      .optional()
      .describe(
        'Rows actually staged from canvas_offset, up to canvas_stage_limit. Coverage is unknown without total_count. Present only when canvas_id is.',
      ),
    canvas_offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Starting row offset of the staged DataCanvas copy (matches the query offset, including 0). When positive, rows before this offset are excluded from table_name; rerun with offset 0 to stage from the start. Present only when canvas_id is.',
      ),
    table_name: z
      .string()
      .optional()
      .describe(
        'Canvas table holding the staged rows; present when canvas_id is. Use it as the FROM target in socrata_dataframe_query SQL; list its columns with socrata_dataframe_describe.',
      ),
    canvas_renamed_columns: z
      .array(
        z
          .object({
            field_name: z.string().describe('Original Socrata API field name.'),
            canvas_name: z
              .string()
              .describe('Safe DuckDB column name staged in table_name for use in SQL.'),
          })
          .describe('Original SODA field name and its staged canvas column name.'),
      )
      .optional()
      .describe(
        'Columns renamed when staging onto the DataCanvas because the original SODA field name was reserved in SQL, blocked by the system-catalog gate, exceeded 63 characters, had non-identifier characters (such as :id), or collided case-insensitively. Present only when canvas_id is and at least one column was renamed.',
      ),
  }),

  // Agent-facing context: empty-result notice, plus truncation disclosure when the
  // row cap was hit. Reaches structuredContent and content[] automatically — no format() entry needed.
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when the query returned zero rows (tailored to active where/search/having clauses, including case-sensitive text filter hints; past offset 0, whether the offset passed the end of the match, with unique-order paging guidance), or when more rows match past this page: how to page with one unique order (:id for plain rows where available, all grouping expressions for grouped queries, or all distinct projected values for SELECT DISTINCT; live updates can still shift pages), naming the requested and served limit when a limit above the 5,000-row per-call cap was served as 5,000; the staged table to query when the result spilled, any earlier rows excluded when offset is positive (with offset 0 recovery), any earlier table of that name it replaced, any columns renamed for canvas SQL (canvas_renamed_columns), and a TRY_CAST(col AS DOUBLE) caveat when SODA omitted column type headers or a number column held non-numeric values; or why nothing was staged, naming a canvas_id or table_name that stage false left unused. Absent otherwise.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when more rows match past this page: total_count exceeds offset + row_count, or rows filled the limit and no count was made. Spills to canvas when enabled and stage is not false; table_name names the staged table.',
      ),
    shown: z.number().optional().describe('Rows returned in this response when capped.'),
    cap: z.number().optional().describe('The row limit that was applied when capped.'),
  },

  errors: [
    {
      reason: 'query_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The gateway refused query clauses but a bare row request succeeded.',
      recovery:
        "Simplify the query and use SoQL syntax; conditional aggregates use case(condition, value, true, fallback), for example sum(case(status = 'Closed', 1, true, 0)).",
    },
    {
      reason: 'not_tabular',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The asset has no queryable rows: SODA refused row access (HTTP 403), as stories, measures, files, and links do, or answered with no fields, as maps, charts, calendars, and visualizations do. On either path data.dataset_id names the asset, and data.asset_type and data.parent_dataset_ids name its type and the tables it is built on, when the catalog lists them.',
      recovery:
        'Call socrata_get_dataset with the same domain and dataset_id for the portal page URL and any file or external links, or find a queryable table with socrata_find_datasets using only: "datasets" and retry with its dataset_id and domain.',
    },
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The dataset does not exist on the domain queried — including a gateway HTTP 403 for an ID the portal does not serve.',
      recovery:
        'The ID may belong to a different portal — retry with the domain from the same socrata_find_datasets result, or search again with socrata_find_datasets; the dataset may also have been retired.',
    },
    {
      reason: 'unknown_domain',
      code: JsonRpcErrorCode.NotFound,
      when: 'The domain does not serve the Socrata API to this server: its hostname does not resolve (DNS ENOTFOUND), its API answered HTTP 404 without a Socrata error body, it redirected the request to another host that did not answer with Socrata data, or a gateway refused a dataset the Discovery catalog lists there.',
      recovery:
        'The domain is not serving the Socrata API. Check the hostname for typos and pass a bare portal hostname such as data.cityofnewyork.us, or pick one from socrata_list_portals.',
    },
    {
      reason: 'invalid_domain',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The domain is not a hostname, even after dropping a URL scheme, path, or query.',
      recovery:
        'Pass a bare portal hostname such as data.cityofnewyork.us, or pick one from socrata_list_portals.',
    },
    {
      reason: 'soql_error',
      code: JsonRpcErrorCode.ValidationError,
      when: 'SoQL syntax error, unknown column or function, type mismatch, or grouping/aggregate-context error. data.socrataCode carries the upstream code and data.column the offending token when upstream names one. One bare row request reads the field types: on a type mismatch data.referenced_columns lists the fields the query names, with their SODA types; on an unknown column that upstream names, data.similar_columns lists the field names that resemble it. Each is absent when that read fails or nothing matches.',
      recovery:
        "Check API field names (field_name) and data types with socrata_get_dataset. Text columns need single-quoted strings (year='2020'); Number columns use bare literals (year=2020).",
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'SODA endpoint returned 429.',
      retryable: true,
      recovery: 'Retry after a short delay. Set SOCRATA_APP_TOKEN for higher per-IP rate limits.',
    },
    {
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: 'The portal did not answer the query within the 50-second time limit the call shares across its requests, retries included.',
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry with a narrower where clause, or omit order if you do not need sorted results or stable pagination.',
    },
  ],

  async handler(input, ctx) {
    const domain = input.domain?.trim() ? input.domain.trim() : getServerConfig().defaultDomain;

    // Served limit: a limit between the cap and the ceiling is served at the cap.
    const limit = Math.min(input.limit, QUERY_LIMIT_CAP);
    ctx.log.info('Querying dataset', {
      domain,
      datasetId: input.dataset_id,
      limit,
      requestedLimit: input.limit,
    });

    const svc = getSocrataService();
    const search = input.search?.trim() ? input.search : undefined;
    const select = input.select?.trim() ? input.select : undefined;
    const where = input.where?.trim() ? input.where : undefined;
    const group = input.group?.trim() ? input.group : undefined;
    const having = input.having?.trim() ? input.having : undefined;
    const order = input.order?.trim() ? input.order : undefined;
    const clauses = {
      ...(search ? { search } : {}),
      ...(select ? { select } : {}),
      ...(where ? { where } : {}),
      ...(group ? { group } : {}),
      ...(having ? { having } : {}),
      ...(order ? { order } : {}),
    };
    let qResult: QueryResult;
    try {
      qResult = await svc.queryDataset(
        {
          domain,
          datasetId: input.dataset_id,
          ...clauses,
          limit,
          offset: input.offset,
        },
        ctx,
      );
    } catch (err) {
      // Re-throw service failures that map to declared contract reasons via
      // ctx.fail so a recovery hint reaches the wire. A not_found whose ID the
      // Discovery catalog places on another portal names that portal, a
      // soql_error takes the hint for its upstream code and the columns the
      // service read, and a not_tabular asset the catalog lists as built on
      // other assets names them, instead of the static hint.
      if (err instanceof McpError) {
        const data = (err.data ?? {}) as Record<string, unknown>;
        const { reason, found_on_domain: foundOn } = data;
        if (
          reason === 'not_found' ||
          reason === 'not_tabular' ||
          reason === 'query_rejected' ||
          reason === 'unknown_domain' ||
          reason === 'invalid_domain' ||
          reason === 'soql_error' ||
          reason === 'rate_limited'
        ) {
          const recovery: Recovery | undefined =
            reason === 'not_found' && typeof foundOn === 'string'
              ? { hint: `${input.dataset_id} is on ${foundOn} — retry with domain "${foundOn}".` }
              : reason === 'soql_error'
                ? soqlRecovery(data)
                : reason === 'not_tabular'
                  ? parentsRecovery(input.dataset_id, data)
                  : undefined;
          throw ctx.fail(
            reason,
            err.message,
            { ...data, ...(recovery ? { recovery: { hint: recovery.hint } } : {}) },
            { cause: err, ...(recovery?.literals ? { literals: recovery.literals } : {}) },
          );
        }
      }
      throw err;
    }

    // A wider read or recount can establish how many rows remain past the page.
    const { rowCount, totalCount } = qResult;
    const total = totalCount != null && totalCount > rowCount ? totalCount : undefined;
    // More rows match past this page: the count says so, or the page filled the served limit and no count was made.
    const truncated =
      rowCount >= limit && (totalCount == null || totalCount > input.offset + rowCount);

    if (rowCount === 0) {
      if (input.offset > 0 && total != null) {
        ctx.enrich.notice(
          `The offset ${input.offset} is past the end of the ${total} matching ${total === 1 ? 'row' : 'rows'}. Page with an offset below ${total}. ${UNIQUE_ORDER_PAGING}`,
        );
      } else if (input.offset > 0 && totalCount == null) {
        ctx.enrich.notice(
          `No rows returned at offset ${input.offset}; the offset may be past the end of the matching rows, which could not be counted. Rerun with offset 0 to tell that apart from a filter that matches nothing. ${UNIQUE_ORDER_PAGING}`,
        );
      } else {
        ctx.enrich.notice(zeroRowNotice(input.dataset_id, { where, search, having }));
      }
    }

    // Stage the match on the DataCanvas when one is available, rows remain past
    // this page, and the caller did not opt out with stage: false.
    let spill:
      | {
          canvasId: string;
          rowCount: number;
          offset: number;
          tableName: string;
          replacedRowCount?: number;
          renamedColumns: CanvasRenamedColumn[];
          unresolvedFieldTypes: boolean;
          keptTextNumbers: string[];
        }
      | undefined;
    // Why nothing was staged: a spill that failed, or a caller-named canvas or table the call made none of.
    let notStaged: string | undefined;
    const canvas = getCanvas();
    const stageLimit = stagingLimit(input.stage_limit, qResult.fieldCount);
    // The canvas inputs stage: false leaves unused. Without a canvas, stage changes nothing.
    const unused =
      canvas && !input.stage
        ? [
            ...(input.canvas_id ? [`canvas_id ${input.canvas_id}`] : []),
            ...(input.table_name ? [`table_name "${input.table_name}"`] : []),
          ]
        : [];
    const tableName =
      input.table_name ??
      `${/^[0-9]/.test(input.dataset_id) ? 't_' : ''}${input.dataset_id.replaceAll('-', '_')}_rows`;
    const reserved =
      canvas &&
      input.stage &&
      (truncated || (input.table_name && rowCount > 1)) &&
      isCatalogName(tableName);
    if (truncated && reserved) {
      notStaged = `Nothing was staged because canvas SQL reserves "${tableName}" for the system catalog. Retry with a different table_name such as crimes_2024.`;
    } else if (canvas && truncated && input.stage) {
      let instance: Awaited<ReturnType<typeof canvas.acquire>> | undefined;
      try {
        // Resolve a caller-supplied canvas_id before spending a staging fetch;
        // defer minting a fresh canvas until rows and stageable columns are ready
        // so a failed fetch or computed-region-only projection leaks no canvas.
        if (input.canvas_id) {
          instance = await canvas.acquire(input.canvas_id, ctx);
        }
        // A single read avoids page drift under a non-unique order.
        const staged = await svc.fetchStagingRows(
          {
            domain: qResult.domain,
            datasetId: input.dataset_id,
            ...clauses,
            offset: input.offset,
          },
          stageLimit,
          ctx,
        );
        if (staged.length === 0) {
          notStaged = 'Nothing was staged: the staging request returned no rows.';
        } else {
          const isUnprojected = (!select || select.trim() === '*') && !group;
          const effectiveFieldTypes =
            qResult.fieldTypes ??
            (isUnprojected
              ? await svc.fetchViewsFieldTypes(qResult.domain, input.dataset_id, ctx)
              : undefined);
          const plan = buildStagingPlan(staged, effectiveFieldTypes);
          if (!plan) {
            notStaged =
              'Nothing was staged: no stageable columns remained after excluding Socrata computed-region fields.';
          } else {
            if (!effectiveFieldTypes) {
              ctx.log.warning(
                'SODA X-SODA2-Fields/X-SODA2-Types headers missing or malformed — spilled table uses inferred column types',
                { datasetId: input.dataset_id, tableName },
              );
            }
            instance ??= await canvas.acquire(undefined, ctx);
            // The table this spill replaces: one the canvas already holds under
            // the name. A canvas this call minted holds none.
            const [replaced] = instance.isNew
              ? []
              : await instance.describe({ tableName, signal: ctx.signal });
            const registered = await instance.registerTable(tableName, plan.rows, {
              schema: plan.schema,
              signal: ctx.signal,
            });
            spill = {
              canvasId: instance.canvasId,
              rowCount: registered.rowCount,
              offset: input.offset,
              tableName: registered.tableName,
              ...(replaced ? { replacedRowCount: replaced.rowCount } : {}),
              renamedColumns: plan.renamedColumns,
              unresolvedFieldTypes: effectiveFieldTypes === undefined,
              keptTextNumbers: plan.keptTextNumbers,
            };
            ctx.log.info('Spilled query result to DataCanvas', spill);
          }
        }
      } catch (err) {
        // Staging is best-effort: the inline page stands and the notice says
        // why nothing was staged. A cancelled call stays cancelled.
        if (instance?.isNew && typeof canvas.drop === 'function') {
          await canvas.drop(instance.canvasId, ctx).catch(() => {});
        }
        ctx.signal.throwIfAborted();
        notStaged = notStagedNotice(err);
        ctx.log.warning('DataCanvas spillover failed', { error: String(err) });
      }
    } else if (unused.length > 0 && rowCount > 0) {
      notStaged = `Nothing was staged: stage is false, so ${unused.join(' and ')} went unused.`;
    } else if (input.table_name && rowCount > 0) {
      const advice = reserved
        ? ` Canvas SQL reserves "${tableName}" for the system catalog. Rerun with a limit below ${rowCount} and a different table_name such as crimes_2024 to stage these rows.`
        : rowCount > 1
          ? ` Rerun with a limit below ${rowCount} to stage these rows.`
          : '';
      notStaged = canvas
        ? `Nothing was staged as table "${input.table_name}": no rows match past this page, and only a match that runs past the page is staged.${advice}`
        : `Nothing was staged as table "${input.table_name}": this server has no DataCanvas.`;
    }

    if (truncated) {
      // One call: truncated() writes `notice`, which is last-wins. Only claim an
      // exact count when the recount produced one — total_count is absent when
      // the recount failed or timed out. A limit served below the one asked
      // names both and the offset that continues; raising limit helps only
      // below the cap.
      const exact = total != null ? ' (exact count in total_count)' : '';
      const clamped = limit < input.limit;
      const more = clamped
        ? `The requested limit ${input.limit} was served as ${limit}: the per-call cap is ${QUERY_LIMIT_CAP}, and more rows may match${exact}. Continue with offset ${input.offset + rowCount}.`
        : `Rows filled the limit — more rows may match${exact}.`;
      const paging = clamped
        ? ''
        : limit < QUERY_LIMIT_CAP
          ? ` Page with offset or raise limit (max ${QUERY_LIMIT_CAP}).`
          : ' Page with offset.';
      const replaced =
        spill?.replacedRowCount != null
          ? ` Replaced table "${spill.tableName}" (previously ${spill.replacedRowCount.toLocaleString()} rows).`
          : '';
      const renamedNote = spill ? renamedColumnsNotice(spill.renamedColumns) : '';
      const typesNote = spill
        ? unresolvedTypesNotice(spill.unresolvedFieldTypes, spill.keptTextNumbers)
        : '';
      const reduction =
        stageLimit < input.stage_limit
          ? ` Reduced stage_limit from ${input.stage_limit.toLocaleString()} to ${stageLimit.toLocaleString()} because ${qResult.fieldCount === undefined ? 'the page width is unknown' : `the page has ${qResult.fieldCount} fields`}.`
          : '';
      const coverage = total == null ? ' Coverage beyond the staged rows is unknown.' : '';
      const stagedBounds =
        spill && spill.offset > 0
          ? `The staged copy starts at offset ${spill.offset} (excluding the ${spill.offset.toLocaleString()} earlier ${spill.offset === 1 ? 'row' : 'rows'}) and has a limit of ${rowQuantity(stageLimit)} from that offset — rerun with offset 0 to stage from the start, or page with offset for rows beyond it.`
          : `The staging limit is ${rowQuantity(stageLimit)}; page with offset for rows beyond it.`;
      ctx.enrich.truncated({
        shown: rowCount,
        cap: limit,
        guidance: spill
          ? `${more} Staged ${rowQuantity(spill.rowCount)} as table "${spill.tableName}" on canvas ${spill.canvasId}: list its columns with socrata_dataframe_describe, then run SQL with socrata_dataframe_query.${replaced}${renamedNote}${typesNote}${reduction} ${stagedBounds}${coverage} ${UNIQUE_ORDER_PAGING}`
          : `${more}${notStaged ? ` ${notStaged}` : ''}${paging} ${UNIQUE_ORDER_PAGING}`,
      });
    } else if (notStaged) {
      ctx.enrich.notice(notStaged);
    }

    return {
      rows: qResult.rows,
      row_count: rowCount,
      ...(total != null ? { total_count: total } : {}),
      assembled_query: qResult.assembledQuery,
      domain: qResult.domain,
      dataset_id: input.dataset_id,
      ...(spill
        ? {
            canvas_id: spill.canvasId,
            canvas_stage_limit: stageLimit,
            canvas_row_count: spill.rowCount,
            canvas_offset: spill.offset,
            table_name: spill.tableName,
            ...(spill.renamedColumns.length > 0
              ? { canvas_renamed_columns: spill.renamedColumns }
              : {}),
          }
        : {}),
    };
  },

  format: (result) => {
    const lines: string[] = [];
    lines.push(`**${result.row_count} rows** from \`${result.dataset_id}\` on ${result.domain}`);
    if (result.total_count != null) {
      lines.push(
        `_Total matching rows: ${result.total_count.toLocaleString()} — paginate with offset using one unique order, or narrow the query._`,
      );
    }
    // Caller clauses (a where value like '*none*') read back verbatim.
    lines.push(...codeEcho('Query', result.assembled_query));
    if (result.canvas_id) {
      const staged =
        result.canvas_row_count != null
          ? `${rowQuantity(result.canvas_row_count)} staged`
          : 'rows staged';
      const table = result.table_name ? ` as table \`${result.table_name}\`` : '';
      const fromOffset = result.canvas_offset != null ? ` from offset ${result.canvas_offset}` : '';
      const bound =
        result.canvas_stage_limit == null
          ? 'bounded copy'
          : `bounded copy, up to ${rowQuantity(result.canvas_stage_limit)}`;
      const capNote =
        result.canvas_offset != null && result.canvas_offset > 0
          ? `${bound} from that offset — earlier rows excluded; rerun with offset 0 to stage from the start, or page with offset using one unique order for any beyond the cap`
          : `${bound}; page with offset using one unique order for any beyond the cap`;
      lines.push(
        `**Canvas ID:** ${result.canvas_id} — ${staged}${table}${fromOffset}; list its columns with socrata_dataframe_describe, then run SQL with socrata_dataframe_query (${capNote})`,
      );
    }
    if (result.canvas_renamed_columns && result.canvas_renamed_columns.length > 0) {
      const pairs = result.canvas_renamed_columns.map(
        (c) => `${renderFieldNameInline(c.field_name, false)} → \`${c.canvas_name}\``,
      );
      lines.push(`**Renamed canvas columns:** ${pairs.join(', ')}`);
    }

    if (result.rows.length === 0) {
      lines.push('\n_No rows returned._');
      return [{ type: 'text', text: lines.join('\n') }];
    }

    lines.push('');

    // Columns are every key any row carries, in first-appearance order: SODA
    // omits a null-valued key from its row, so the first row alone would drop
    // a column that is null there. A row without a key gets an empty cell.
    // Render as a markdown table when that union is not too wide.
    const cols = [...new Set(result.rows.flatMap((row) => Object.keys(row)))];

    // Render every row structuredContent carries — result.rows is already bounded
    // by the caller's `limit`, so a second render-only cap here would silently
    // drop rows from content[] that structuredContent-reading clients still see.
    if (cols.length > 0 && cols.length <= 10) {
      // Row values (and column keys) are upstream-controlled — escape pipes and
      // encode line breaks as &#10;/&#13; so a value can never split its cell or its row.
      lines.push(`| ${cols.map((c) => escapeTableCell(c)).join(' | ')} |`);
      lines.push(`| ${cols.map(() => ':---').join(' | ')} |`);
      for (const row of result.rows) {
        lines.push(`| ${cols.map((c) => tableCell(row[c])).join(' | ')} |`);
      }
    } else {
      // Fall back to fenced JSON for wide datasets — the fence is sized past any
      // backtick run in the payload so row values cannot break out of it.
      for (const row of result.rows) {
        lines.push(...fencedJson(JSON.stringify(row)));
      }
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
