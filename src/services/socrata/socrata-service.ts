/**
 * @fileoverview Socrata SODA API and Discovery API client.
 * Handles dataset discovery, schema inspection, SoQL query execution, and portal listing.
 * @module services/socrata/socrata-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import {
  McpError,
  notFound,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { httpErrorFromResponse, isRecord, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { referencedColumns, similarColumns } from './soql-columns.js';
import type {
  DatasetColumn,
  DatasetMetadata,
  DiscoveryResult,
  FindDatasetsOptions,
  PortalEntry,
  QueryDatasetOptions,
  QueryResult,
  RowCountSource,
  SodaError,
} from './types.js';
import { DATASET_ID_PATTERN } from './types.js';

/**
 * Wall-clock budget every upstream request of one tool call or resource read
 * shares: each request's retries and backoffs, the side lookups, the recount,
 * and the canvas staging copy. It ends before the 60 s request timeout MCP SDK
 * clients apply by default, so a slow portal reaches the caller as a typed
 * `retry_deadline_exceeded` rather than a client-side timeout.
 */
const CALL_DEADLINE_MS = 50_000;

/** Discovery API base URL (cross-portal). */
const DISCOVERY_BASE = 'https://api.us.socrata.com/api/catalog/v1';

/** Host of the Discovery API — its 404s mean an unindexed `domains` filter, never a missing dataset. */
const DISCOVERY_HOST = new URL(DISCOVERY_BASE).host;

/**
 * Budget for the best-effort Discovery `?ids=` lookup on a dataset not_found,
 * or on a not_tabular asset (SODA's non-tabular 403, or a row answer with no
 * fields). One attempt, outside `withRetry` — the lookup only runs on a
 * request that has already failed (live: 0.33–1.5 s per call), so it must
 * never add more than this. The call's deadline caps it further.
 */
const DISCOVERY_LOOKUP_TIMEOUT_MS = 2_500;

/**
 * The bare-row gateway diagnostic on an already-failed query: one attempt,
 * without retries; the call's deadline caps it further.
 */
const QUERY_DIAGNOSTIC_TIMEOUT_MS = 2_500;

/**
 * Budget for the bare `$limit=0` field-type read behind a `soql_error`'s
 * column hints: one attempt, no retries, capped further by the call's
 * deadline. The row endpoint plans even a zero-row read through the query
 * coordinator (live, Chicago `ijzp-q8t2`: 0.3–11.8 s, median about 5 s), so
 * the read gets the recount's bound, which still leaves the failed query most
 * of the 50 s deadline.
 */
const FIELD_TYPE_READ_TIMEOUT_MS = 15_000;

/**
 * Budget for the best-effort recount of a query's matching rows: one attempt,
 * no retries, capped further by the call's deadline. A distinct or grouped
 * recount scans every match while the limited query it counts can stop early
 * (live: Chicago's 34-group recount took 8.4 s), so the page never waits on it
 * past this.
 */
const RECOUNT_TIMEOUT_MS = 15_000;

/** A lowercase DNS hostname with at least one dot and an alphabetic (or punycode) TLD. */
const HOSTNAME_PATTERN =
  /^(?=.{1,253}$)(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+(?:[a-z]{2,63}|xn--[a-z\d-]{1,59})$/;

/** The query coordinator's trailing `; position: Map(…)` echo on a SoQL error message. */
const SODA_POSITION_ECHO = /;\s*position: Map\([\s\S]*$/;

/** Prefix of Socrata's system computed-region columns — geospatial join artifacts. */
const COMPUTED_REGION_PREFIX = ':@computed_region_';

/**
 * Curated list of well-known Socrata portals.
 * The Discovery API no longer exposes a /domains listing endpoint (returns 404),
 * so membership is static; per-portal dataset counts are fetched live from the
 * catalog endpoint and TTL-cached (see the portal-count cache below).
 *
 * Every domain is a live Discovery-catalog member — verified 2026-09-22 via
 * `?domains=<domain>&search_context=<domain>&only=dataset&limit=0` returning
 * 200 with a resultSetSize (the same scope {@link discoveryScope} builds). A
 * zero count is honest signal (the portal exposes no dataset-type assets to
 * the catalog), not a dead portal; a 404 "Domain not found" is a dead one.
 * Each entry is the host the portal serves SODA from without a redirect
 * (`data.sfgov.org` 301s to `data.sf.gov`). Re-verify with the same probe
 * before changing membership.
 */
const KNOWN_PORTALS: ReadonlyArray<Omit<PortalEntry, 'datasetCount'>> = [
  // Cities
  { domain: 'data.cityofnewyork.us', organization: 'City of New York' },
  { domain: 'data.cityofchicago.org', organization: 'City of Chicago' },
  { domain: 'data.lacity.org', organization: 'City of Los Angeles' },
  { domain: 'www.dallasopendata.com', organization: 'City of Dallas' },
  { domain: 'data.sf.gov', organization: 'City and County of San Francisco' },
  { domain: 'data.seattle.gov', organization: 'City of Seattle' },
  { domain: 'data.austintexas.gov', organization: 'City of Austin, TX' },
  { domain: 'data.oaklandca.gov', organization: 'City of Oakland' },
  { domain: 'data.nola.gov', organization: 'City of New Orleans' },
  { domain: 'data.kcmo.org', organization: 'City of Kansas City, MO' },
  { domain: 'data.cincinnati-oh.gov', organization: 'City of Cincinnati' },
  { domain: 'data.honolulu.gov', organization: 'City and County of Honolulu' },
  { domain: 'data.cambridgema.gov', organization: 'City of Cambridge, MA' },
  { domain: 'data.providenceri.gov', organization: 'City of Providence, RI' },
  { domain: 'data.brla.gov', organization: 'City of Baton Rouge, LA' },
  { domain: 'data.norfolk.gov', organization: 'City of Norfolk, VA' },
  { domain: 'data.mesaaz.gov', organization: 'City of Mesa, AZ' },
  // States
  { domain: 'data.ny.gov', organization: 'State of New York' },
  { domain: 'data.texas.gov', organization: 'State of Texas' },
  { domain: 'data.wa.gov', organization: 'State of Washington' },
  { domain: 'data.colorado.gov', organization: 'State of Colorado' },
  { domain: 'data.oregon.gov', organization: 'State of Oregon' },
  { domain: 'data.ct.gov', organization: 'State of Connecticut' },
  { domain: 'data.illinois.gov', organization: 'State of Illinois' },
  { domain: 'data.michigan.gov', organization: 'State of Michigan' },
  { domain: 'opendata.maryland.gov', organization: 'State of Maryland' },
  { domain: 'data.pa.gov', organization: 'Commonwealth of Pennsylvania' },
  { domain: 'data.nj.gov', organization: 'State of New Jersey' },
  { domain: 'data.delaware.gov', organization: 'State of Delaware' },
  { domain: 'data.vermont.gov', organization: 'State of Vermont' },
  { domain: 'data.mo.gov', organization: 'State of Missouri' },
  // Counties
  { domain: 'data.kingcounty.gov', organization: 'King County, WA' },
  { domain: 'datacatalog.cookcountyil.gov', organization: 'Cook County, IL' },
  { domain: 'data.montgomerycountymd.gov', organization: 'Montgomery County, MD' },
  { domain: 'data.sccgov.org', organization: 'County of Santa Clara, CA' },
  // Federal agencies
  { domain: 'data.cdc.gov', organization: 'Centers for Disease Control and Prevention' },
  { domain: 'data.energystar.gov', organization: 'U.S. EPA ENERGY STAR' },
  // Canada
  { domain: 'data.edmonton.ca', organization: 'City of Edmonton' },
  { domain: 'data.calgary.ca', organization: 'City of Calgary' },
];

/**
 * Discovery-catalog domain aliases. A few portals keep a public vanity domain
 * for direct SODA access (metadata + row queries by dataset ID) while their
 * catalog assets are indexed under a separate Socrata tenant with a different
 * hostname — so a Discovery `domains` filter naming the vanity domain alone
 * matches nothing. Every Discovery scope built for a domain listed here — a
 * scoped {@link SocrataService.findDatasets} search and the portal dataset
 * count — comma-joins each alias in (an OR); the caller's original domain is
 * always retained, never substituted. Portals whose catalog is federated from
 * a hub tenant need no entry: `search_context` (see {@link discoveryScope})
 * already covers them. Both hostnames still serve the SODA
 * views/resource endpoints for the same dataset ID, so get/query chaining works
 * regardless of which domain is reported back — and a not_found lookup that
 * finds the ID under an alias is not a portal mismatch.
 *
 * Seattle: `data.seattle.gov` (→ seattle.socrata.com) has zero Discovery members;
 * its datasets are cataloged under `cos-data.seattle.gov` (a distinct
 * *.cust.socrata.net tenant, not a DNS alias). Verified live 2026-07-10 against
 * api.us.socrata.com/api/catalog/v1. Extend this map as other such portals surface.
 */
const DISCOVERY_DOMAIN_ALIASES: Readonly<Record<string, readonly string[]>> = {
  'data.seattle.gov': ['cos-data.seattle.gov'],
};

/**
 * The Discovery params that scope a request to one portal. `domains` is the
 * domain itself plus any known catalog alias, comma-joined (an OR) — the
 * caller's domain always stays in the filter, never substituted.
 * `search_context` asks the catalog to answer as that portal: it adds the
 * datasets the portal federates from another tenant (a city or state data hub,
 * an internal publishing site) and reports them under the portal's own domain,
 * where SODA serves them. Without it, a portal whose catalog is federated from
 * a hub counts near zero (live 2026-09-22: data.austintexas.gov 0 → 710,
 * data.illinois.gov 0 → 297, data.mesaaz.gov 18 → 321, data.sf.gov 4 → 666).
 */
function discoveryScope(domain: string): { domains: string; search_context: string } {
  const aliases = DISCOVERY_DOMAIN_ALIASES[domain];
  return {
    domains: aliases ? [domain, ...aliases].join(',') : domain,
    search_context: domain,
  };
}

/** True when two hostnames are the same portal, directly or via a Discovery alias. */
function sameCatalogPortal(a: string, b: string): boolean {
  return (
    a === b ||
    (DISCOVERY_DOMAIN_ALIASES[a]?.includes(b) ?? false) ||
    (DISCOVERY_DOMAIN_ALIASES[b]?.includes(a) ?? false)
  );
}

/**
 * Reduce a caller-supplied portal domain to a bare lowercase hostname — the
 * form every request URL and Discovery filter is built from. Accepts the URL
 * forms a portal's address bar shows (`https://data.cdc.gov/browse?x=1`):
 * an `http`/`https` scheme, path, query, fragment, port, trailing slash, and the
 * DNS root dot (`data.cdc.gov.`) are dropped. Anything that is still not a
 * dotted hostname fails fast as
 * `invalid_domain` — a typed input error, raised before any request, so it is
 * never retried.
 */
export function normalizeDomain(domain: string): string {
  const trimmed = domain.trim();
  const scheme = /^([a-z][a-z\d+.-]*):\/\//i.exec(trimmed)?.[1]?.toLowerCase();
  let host: string | undefined;
  if (scheme === undefined || scheme === 'http' || scheme === 'https') {
    try {
      host = new URL(scheme ? trimmed : `https://${trimmed}`).hostname.replace(/\.$/, '');
    } catch {
      // Unparseable — rejected below.
    }
  }
  if (!host || !HOSTNAME_PATTERN.test(host)) {
    throw validationError(
      `Invalid domain ${JSON.stringify(domain)}: expected a portal hostname such as data.cityofnewyork.us.`,
      { reason: 'invalid_domain', domain },
    );
  }
  return host;
}

/** Parse a response body as JSON; undefined when it is not JSON. */
function parseJsonBody(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return;
  }
}

/** True for a JSON array whose every element is a string. */
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

/** The fields a `/resource` response returned, from its `X-SODA2-Fields` header; undefined when missing or not a JSON string array. */
function sodaFields(headers: Headers): string[] | undefined {
  const fields = parseJsonBody(headers.get('X-SODA2-Fields') ?? '');
  return isStringArray(fields) ? fields : undefined;
}

/**
 * The SODA type of each field a `/resource` response returned, from its
 * `X-SODA2-Fields` / `X-SODA2-Types` headers (JSON string arrays, index-aligned).
 * Undefined when either header is missing, is not a string array, or the two
 * differ in length — the pairing is then unknowable.
 */
function parseFieldTypes(headers: Headers): Map<string, string> | undefined {
  const fields = sodaFields(headers);
  const types = parseJsonBody(headers.get('X-SODA2-Types') ?? '');
  if (!fields || !isStringArray(types) || fields.length !== types.length) return;
  return new Map(fields.map((field, i) => [field, types[i] as string]));
}

/** A string with non-whitespace content, else undefined — an optional upstream label. */
function nonBlankString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** Portal labels are identifiers. New York publishes both "See Also" and "See Also ". */
function customFields(metadata: unknown): DatasetMetadata['customMetadata'] {
  if (!isRecord(metadata) || !isRecord(metadata.custom_fields)) return;
  const groups: Record<string, Record<string, string>> = Object.create(null);
  for (const [group, fields] of Object.entries(metadata.custom_fields)) {
    if (!isRecord(fields)) continue;
    const entries: Record<string, string> = Object.create(null);
    for (const [label, raw] of Object.entries(fields)) {
      const value = nonBlankString(raw);
      if (value) entries[label] = value;
    }
    if (Object.keys(entries).length) groups[group] = entries;
  }
  return Object.keys(groups).length ? groups : undefined;
}

/**
 * The dataset IDs in a Discovery `parent_fxf` list, in its order; an entry
 * that is not a four-by-four ID is skipped. Undefined when none remain, so the
 * field is omitted rather than reported empty.
 */
function catalogParentIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return;
  const ids = value.filter((v): v is string => typeof v === 'string' && DATASET_ID_PATTERN.test(v));
  return ids.length > 0 ? ids : undefined;
}

/** What one Discovery `?ids=` record says about an asset; each field absent when the record lacks it. */
interface CatalogRecord {
  /** `resource.type`: dataset, filter, map, chart, … */
  assetType?: string;
  /** The portal that catalogs the asset (`metadata.domain`). */
  domain?: string;
  /** `resource.parent_fxf`: the assets this one is built from. */
  parentDatasetIds?: string[];
}

/**
 * True for an error body the SODA API itself wrote: a `message` plus `error: true`
 * (the codeless 404 some resource paths answer) or a `code`/`errorCode` key.
 * Every live Socrata error carries one of these; a gateway page, another
 * platform's JSON error, or a non-JSON body does not.
 */
function isSodaErrorBody(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const b = body as Record<string, unknown>;
  return typeof b.message === 'string' && (b.error === true || 'code' in b || 'errorCode' in b);
}

/**
 * The errno-style code on a rejected `fetch`: Bun sets it on the error itself,
 * Node's undici on `cause` (both verified live for a DNS failure).
 */
function fetchErrorCode(err: unknown): unknown {
  if (typeof err !== 'object' || err === null) return;
  const { code, cause } = err as { code?: unknown; cause?: unknown };
  if (code !== undefined) return code;
  return typeof cause === 'object' && cause !== null
    ? (cause as { code?: unknown }).code
    : undefined;
}

/**
 * What a 2xx body must be to answer the request. A body that is not is never
 * returned as data: redirected off the requested host it is `unknown_domain`;
 * from the requested host itself it fails with `sameHostReason`.
 */
interface ExpectedBody {
  /** Noun phrase for error messages, e.g. "the metadata of dataset kzjm-xkqj". */
  describe: string;
  /** `sameHost` is false when a redirect carried the request to another host. */
  matches: (body: unknown, sameHost: boolean) => boolean;
  sameHostReason: 'not_found' | 'unknown_domain';
}

/** A SODA `/resource` answer: always a JSON array of rows, from any host. */
const ROW_ARRAY = {
  describe: 'a SODA row array',
  matches: Array.isArray,
  sameHostReason: 'unknown_domain',
} satisfies ExpectedBody;

/**
 * A views-API answer for `datasetId`: an object whose `id` is that dataset or,
 * from the requested host itself, any four-by-four — the portal answering an
 * alias ID with its canonical record (data.nj.gov `5it6-gc2r` → `t6tk-mr48`).
 * After a redirect to another host only the requested `id` counts.
 */
function datasetMetadata(datasetId: string): ExpectedBody {
  return {
    describe: `the metadata of dataset ${datasetId}`,
    matches: (body, sameHost) => {
      if (typeof body !== 'object' || body === null) return false;
      const { id } = body as Record<string, unknown>;
      return (
        id === datasetId || (sameHost && typeof id === 'string' && DATASET_ID_PATTERN.test(id))
      );
    },
    sameHostReason: 'not_found',
  };
}

/**
 * The human-readable upstream message from a JSON error body, whichever key
 * carries it: SODA uses `message`, Discovery uses `error` as a string.
 */
function upstreamMessage(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return;
  const { message, error } = body as Record<string, unknown>;
  if (typeof message === 'string' && message.trim()) return message.trim();
  if (typeof error === 'string' && error.trim()) return error.trim();
  return;
}

/**
 * Build a status-classified error for a response whose failure this service
 * recognizes. The code, `status`, and `retryAfter` come from
 * `httpErrorFromResponse` — so `withRetry` still honors an upstream
 * `Retry-After` — while the message and `data.reason` are Socrata-specific.
 * The body is never captured: the message already carries what it says, and a
 * non-Socrata host's HTML page must not reach the client.
 */
async function classifiedHttpError(
  response: Response,
  message: string,
  data: Record<string, unknown>,
): Promise<McpError> {
  const base = await httpErrorFromResponse(response, {
    service: 'Socrata',
    captureBody: false,
    data,
  });
  return new McpError(base.code, message, base.data);
}

/**
 * The failure of a request the call's deadline cut off: the `Timeout` and
 * `retry_deadline_exceeded` reason `withRetry` raises, restated against the
 * call's whole budget rather than what was left of it when the request began.
 */
function callDeadlineExceeded(host: string, cause?: unknown): McpError {
  return timeout(
    `The request to ${host} did not complete within this call's ${CALL_DEADLINE_MS / 1000}-second time limit.`,
    { reason: 'retry_deadline_exceeded', host, deadlineMs: CALL_DEADLINE_MS, retryable: true },
    { cause },
  );
}

/** True for the error a request cut off by the call's deadline fails with. */
function isDeadlineExpiry(err: unknown): boolean {
  return err instanceof McpError && err.data?.reason === 'retry_deadline_exceeded';
}

/** How long a successful portal-count refresh stays fresh. */
const PORTAL_COUNT_TTL_MS = 24 * 60 * 60 * 1000;
/** Retry sooner when a refresh produced no counts at all (upstream outage). */
const PORTAL_COUNT_RETRY_MS = 5 * 60 * 1000;
/** Cap on concurrent Discovery count requests during a cache warm. */
const PORTAL_COUNT_CONCURRENCY = 8;

/**
 * Module-scope TTL cache of per-domain dataset counts. Deliberately module-scope
 * rather than `ctx.state`: counts are public upstream reference data shared by
 * every tenant, not tenant state. A failed refresh keeps last-known-good values;
 * domains that have never resolved surface as `datasetCount: null`.
 */
let portalCounts = new Map<string, number>();
let portalCountsNextRefreshAt = 0;
let portalCountsRefresh: Promise<void> | undefined;

/** Reset the module-scope portal-count cache. Test-only. */
export function resetPortalCountCache(): void {
  portalCounts = new Map();
  portalCountsNextRefreshAt = 0;
  portalCountsRefresh = undefined;
}

/** Parse an upstream numeric value (number or non-blank numeric string); undefined otherwise. */
function toFiniteNumber(value: unknown): number | undefined {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Resolve a dataset's row count from views-API metadata. Prefers the top-level
 * `cachedContents` fields; when those are absent (common on live portals),
 * derives the count as the maximum per-column `cachedContents.count` — upstream
 * reports `count = non_null + null` per column, so the max column count is the
 * closest available proxy for total rows.
 */
function deriveRowCount(
  raw: Record<string, unknown>,
  rawColumns: unknown[],
): { rowCount?: number; rowCountSource?: RowCountSource } {
  const top = (raw.cachedContents ?? {}) as Record<string, unknown>;
  const direct = toFiniteNumber(top.total_rows) ?? toFiniteNumber(top.rows_reviewed);
  if (direct != null) {
    return { rowCount: direct, rowCountSource: 'top_level_cached_contents' };
  }

  let max: number | undefined;
  for (const c of rawColumns) {
    const cached = ((c as Record<string, unknown>).cachedContents ?? {}) as Record<string, unknown>;
    const count = toFiniteNumber(cached.count);
    if (count != null && (max == null || count > max)) max = count;
  }
  return max != null ? { rowCount: max, rowCountSource: 'column_cached_contents' } : {};
}

/** Socrata geo/spatial column type names (dataTypeName or renderTypeName). */
const GEO_TYPES = new Set([
  'location',
  'point',
  'polygon',
  'line',
  'multipoint',
  'multiline',
  'multipolygon',
  'geo_entity',
  'geometry',
]);

export class SocrataService {
  /**
   * Set to `true` once Socrata rejects the configured app token (403 invalid
   * token). While set, {@link buildHeaders} omits `X-App-Token`, so every later
   * request — and the immediate keyless retry in {@link fetchJson} — runs keyless.
   * Process-lifetime state, cleared by a restart with a corrected token. An
   * instance field (not module scope) so the singleton owns it and each
   * `new SocrataService()` in tests starts with a clean slate.
   */
  private appTokenDisabled = false;

  /**
   * When each call's deadline ({@link CALL_DEADLINE_MS}) runs out, keyed by its
   * context. Every tool call and resource read has its own `Context`, so the
   * first upstream request a call makes starts its clock and every later one
   * — any service method, the recount, the staging copy — shares it.
   */
  private readonly callDeadlines = new WeakMap<Context, number>();

  /**
   * Milliseconds left on the call's deadline, never negative. A best-effort
   * side request bounds itself by `Math.min(its own cap, remainingMs(ctx))`.
   */
  private remainingMs(ctx: Context): number {
    let expiresAt = this.callDeadlines.get(ctx);
    if (expiresAt === undefined) {
      expiresAt = Date.now() + CALL_DEADLINE_MS;
      this.callDeadlines.set(ctx, expiresAt);
    }
    return Math.max(0, expiresAt - Date.now());
  }

  /** Build the default request headers, adding the app token unless it's disabled. */
  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    const token = getServerConfig().appToken;
    if (token && !this.appTokenDisabled) {
      headers['X-App-Token'] = token;
    }
    return headers;
  }

  /**
   * Fetch JSON from a URL with retry, timeout, and Socrata error classification.
   * The portal host's own answer decides the reason (docs/design.md, "Upstream
   * failure classification"): a hostname DNS has no address for, a 404 that is
   * not a SODA error body, a redirect off the requested host to anything but
   * `expected`, and a Discovery 404 are `unknown_domain`; a SODA 404, a gateway
   * 403 (not a SODA body), and a same-host views answer with no four-by-four
   * `id` are `not_found`; a 429 is `rate_limited` whatever the body. `unknown_domain`
   * and `not_found` are non-transient, so they fail on the first attempt; every
   * other network error and a same-host non-JSON 2xx stay transient.
   */
  private async fetchJson<T>(url: string, ctx: Context, expected?: ExpectedBody): Promise<T> {
    return (await this.fetchJsonResponse<T>(url, ctx, expected)).body;
  }

  /**
   * {@link fetchJson}, also returning the successful response's headers — the
   * `/resource` endpoint carries each returned field's SODA type in them.
   * Every attempt and backoff runs inside the call's deadline
   * ({@link remainingMs}), and nothing is sent once it has passed. Its expiry
   * fails as `retry_deadline_exceeded`, unless the last attempt that got an
   * answer was a 429: then the `rate_limited` failure names the cause.
   * `capMs` makes it a best-effort side request: one attempt, no retries,
   * bounded by `min(capMs, remaining)`; when the cap is the tighter bound, its
   * expiry fails with `withRetry`'s own error naming that bound.
   */
  private async fetchJsonResponse<T>(
    url: string,
    ctx: Context,
    expected?: ExpectedBody,
    capMs?: number,
  ): Promise<{ body: T; headers: Headers }> {
    const host = new URL(url).host;
    const remainingMs = this.remainingMs(ctx);
    if (remainingMs === 0) throw callDeadlineExceeded(host);
    const deadlineMs = capMs === undefined ? remainingMs : Math.min(capMs, remainingMs);
    // The failure of the last attempt that got an answer; an attempt the deadline cut off has none.
    let answered: unknown;
    try {
      return await withRetry(
        async ({ signal }) => {
          try {
            return await this.fetchJsonAttempt<T>(url, host, signal, ctx, expected, capMs);
          } catch (err) {
            if (!signal.aborted) answered = err;
            throw err;
          }
        },
        {
          operation: 'SocrataService.fetchJson',
          context: ctx,
          baseDelayMs: 500,
          signal: ctx.signal,
          deadlineMs,
          ...(capMs === undefined ? {} : { maxRetries: 0 }),
        },
      );
    } catch (err) {
      if (!isDeadlineExpiry(err) || deadlineMs < remainingMs) throw err;
      if (answered instanceof McpError && answered.data?.reason === 'rate_limited') throw answered;
      throw callDeadlineExceeded(host, err);
    }
  }

  /**
   * One attempt of {@link fetchJsonResponse}, classified as {@link fetchJson}
   * describes. `signal` composes the caller's abort with the deadline, so an
   * in-flight request is interrupted rather than left to run out on its own.
   * `capMs` is the caller's side-request cap, kept by the keyless repeat.
   */
  private async fetchJsonAttempt<T>(
    url: string,
    host: string,
    signal: AbortSignal,
    ctx: Context,
    expected: ExpectedBody | undefined,
    capMs: number | undefined,
  ): Promise<{ body: T; headers: Headers }> {
    let response: Response;
    try {
      response = await fetch(url, { headers: this.buildHeaders(), signal });
    } catch (err) {
      // ENOTFOUND is DNS saying the name does not exist — deterministic,
      // unlike EAI_AGAIN (resolver unavailable) or a reset connection. The
      // Discovery host failing to resolve means this server's own network
      // is down, so that stays transient.
      if (host !== DISCOVERY_HOST && fetchErrorCode(err) === 'ENOTFOUND') {
        throw notFound(
          `The request to ${host} failed DNS resolution (ENOTFOUND): no server answers at that hostname.`,
          { host, reason: 'unknown_domain' },
          { cause: err },
        );
      }
      throw err;
    }

    if (!response.ok) {
      // Preserve an unread copy for the framework's generic mapper. This
      // method inspects the original body for Socrata-specific errors first;
      // without a clone, generic failures lose their canonical data.body.
      const errorResponse = response.clone();
      // A structured SODA error (400 SoQL errors, 403 app-token rejection)
      // carries a code key that varies by subsystem: compiler errors use
      // `code`, query-coordinator errors use `errorCode` — accept either.
      const body = parseJsonBody(await response.text());
      const sodaErr =
        typeof body === 'object' &&
        body !== null &&
        ('code' in body || 'errorCode' in body) &&
        'message' in body
          ? (body as SodaError)
          : undefined;

      if (sodaErr) {
        // Map SODA error codes to appropriate MCP errors.
        const socrataCode = sodaErr.code ?? sodaErr.errorCode ?? '';
        if (response.status === 400) {
          // All 400s with a SODA body are SoQL/query errors. The coordinator
          // appends `; position: Map(…)` echoing the fully expanded SELECT
          // and a caret line — hundreds of characters with nothing the
          // caller needs — so the message stops before it. `data.column`
          // names the offending token when upstream supplies one.
          const column = sodaErr.data?.column;
          throw validationError(`SoQL error: ${sodaErr.message.replace(SODA_POSITION_ECHO, '')}`, {
            reason: 'soql_error',
            socrataCode,
            ...(typeof column === 'string' && column ? { column } : {}),
          });
        }
        if (
          response.status === 403 &&
          /app[_ ]token/i.test(sodaErr.message) &&
          getServerConfig().appToken &&
          !this.appTokenDisabled
        ) {
          // Optional-credential degradation: an invalid or revoked
          // SOCRATA_APP_TOKEN is not a hard dependency — the same request
          // succeeds keyless (the no-token default). Disable the token for the
          // rest of the process, warn once, and retry this call keyless.
          // buildHeaders() now omits X-App-Token, so the retry sends no token;
          // a later app-token 403 (flag already set, or no token configured)
          // is a genuine permissions failure and falls through to the generic
          // path below — the keyless retry can never re-enter here. A
          // private-dataset denial returns 403 without mentioning the app token
          // and also takes the generic path. Never log the token value. A
          // capped side request (the recount) repeats under the same cap: one
          // attempt, no retries.
          this.appTokenDisabled = true;
          ctx.log.warning(
            'SOCRATA_APP_TOKEN rejected (invalid or revoked) — falling back to keyless requests; per-IP rate limits apply. Replace or unset the token to restore higher limits.',
            { reason: 'invalid_app_token' },
          );
          return this.fetchJsonResponse<T>(url, ctx, expected, capMs);
        }
      }

      // The request URL stays out of the client-facing error data — a SODA
      // URL carries the caller's SoQL in its query string — so the host is
      // the only upstream locator surfaced.
      const detail = upstreamMessage(body);
      const sodaBody = isSodaErrorBody(body);
      if (
        response.status === 403 &&
        sodaBody &&
        detail === 'no row or column access to non-tabular tables'
      ) {
        throw validationError('This Socrata asset has no queryable rows (non-tabular asset).', {
          host,
          status: 403,
          reason: 'not_tabular',
        });
      }
      if (response.status === 429) {
        throw await classifiedHttpError(
          errorResponse,
          `Socrata rate limited the request to ${host}${detail ? `: ${detail}` : '.'}`,
          { host, reason: 'rate_limited' },
        );
      }
      if (response.status === 404) {
        if (host === DISCOVERY_HOST) {
          throw await classifiedHttpError(
            errorResponse,
            `The Socrata Discovery catalog does not index the requested domain${detail ? ` (${detail})` : ''}.`,
            { host, reason: 'unknown_domain' },
          );
        }
        if (!sodaBody) {
          throw await classifiedHttpError(
            errorResponse,
            `${host} does not look like a Socrata portal: its API answered HTTP 404 without a Socrata error body.`,
            { host, reason: 'unknown_domain' },
          );
        }
        throw await classifiedHttpError(
          errorResponse,
          `Socrata returned HTTP 404 from ${host}${detail ? `: ${detail}` : '.'}`,
          { host, reason: 'not_found' },
        );
      }
      if (response.status === 403 && !sodaBody && host !== DISCOVERY_HOST) {
        // A gateway in front of the portal answered, not the SODA API
        // (live: data.cityofberkeley.info returns this for any dataset ID it
        // does not serve, and 200 for real ones). Whether the ID or the host
        // is wrong is settled by the Discovery lookup in fetchDatasetJson.
        throw notFound(
          `${host} refused the request with HTTP 403 and a gateway page instead of a Socrata error.`,
          { host, status: 403, reason: 'not_found' },
        );
      }

      throw await httpErrorFromResponse(errorResponse, {
        service: 'Socrata',
        data: { host },
      });
    }

    // `fetch` follows redirects; `response.url` is where it landed.
    const finalHost = response.url ? new URL(response.url).host : host;
    const body = parseJsonBody(await response.text());
    if (body === undefined) {
      if (finalHost !== host) {
        throw notFound(
          `${host} does not look like a Socrata portal: the request was redirected to ${finalHost}, which answered with a non-JSON page.`,
          { host, redirectedTo: finalHost, reason: 'unknown_domain' },
        );
      }
      throw serviceUnavailable(
        'Socrata API returned a non-JSON response — likely rate-limited or endpoint unavailable.',
        { host },
      );
    }
    if (expected && !expected.matches(body, finalHost === host)) {
      if (finalHost !== host) {
        throw notFound(
          `${host} does not look like a Socrata portal: the request was redirected to ${finalHost}, which did not answer with ${expected.describe}.`,
          { host, redirectedTo: finalHost, reason: 'unknown_domain' },
        );
      }
      throw notFound(
        expected.sameHostReason === 'not_found'
          ? `${host} did not answer with ${expected.describe}.`
          : `${host} does not look like a Socrata portal: its SODA endpoint did not answer with ${expected.describe}.`,
        { host, reason: expected.sameHostReason },
      );
    }

    return { body: body as T, headers: response.headers };
  }

  /**
   * Fetch one dataset's SODA URL, adding to its failure what the dataset ID
   * makes knowable: a `not_found` names the ID, the domain queried, and the
   * portal the catalog places it on ({@link datasetNotFoundError}); SODA's
   * non-tabular 403 names the asset type and the tables it is built on
   * ({@link nonTabularAssetError}); a row query's `soql_error` names the
   * columns its fix turns on ({@link soqlErrorWithColumns}). `query` marks a
   * row request and carries its clauses. Each addition costs one bounded side
   * request whose failure leaves the original error; only the caller's
   * cancellation replaces it.
   */
  private async fetchDatasetJson<T>(
    url: string,
    domain: string,
    datasetId: string,
    ctx: Context,
    expected: ExpectedBody,
    query?: QueryDatasetOptions,
  ): Promise<{ body: T; headers: Headers }> {
    try {
      return await this.fetchJsonResponse<T>(url, ctx, expected);
    } catch (err) {
      ctx.signal.throwIfAborted();
      if (!(err instanceof McpError)) throw err;
      switch (err.data?.reason) {
        case 'not_found':
          throw await this.datasetNotFoundError(err, domain, datasetId, ctx, query);
        case 'not_tabular':
          throw await this.nonTabularAssetError(domain, datasetId, ctx, err);
        case 'soql_error':
          throw query ? await this.soqlErrorWithColumns(err, domain, datasetId, query, ctx) : err;
        default:
          throw err;
      }
    }
  }

  /**
   * A dataset request's `not_found`, rebuilt for a dataset ID that is only
   * meaningful on its own portal: it names the ID and the domain queried
   * (`data.domain`, `data.dataset_id`) and, when the Discovery catalog places
   * the ID on another portal, that portal (`data.found_on_domain`). A gateway
   * 403 for an ID the catalog places on this very host is the host refusing a
   * real dataset: `unknown_domain`, or `query_rejected` when the row query
   * carried clauses and a bare row request succeeds.
   */
  private async datasetNotFoundError(
    err: McpError,
    domain: string,
    datasetId: string,
    ctx: Context,
    query: QueryDatasetOptions | undefined,
  ): Promise<McpError> {
    const foundOn = (await this.lookupCatalogRecord(datasetId, ctx))?.domain;
    ctx.signal.throwIfAborted();
    const refused = err.data?.status === 403;
    const onThisPortal = foundOn !== undefined && sameCatalogPortal(foundOn, domain);
    if (refused && onThisPortal) {
      const clauses =
        query &&
        [query.select, query.search, query.where, query.group, query.having, query.order].some(
          Boolean,
        );
      if (clauses && (await this.acceptsBareRows(domain, datasetId, ctx))) {
        return validationError(
          'The portal gateway rejected the query text; a bare row request to this dataset succeeded.',
          { host: domain, status: 403, reason: 'query_rejected', dataset_id: datasetId },
          { cause: err },
        );
      }
      return notFound(
        `${domain} refused dataset ${datasetId} with HTTP 403 and a gateway page although the Discovery catalog lists it there: the host is not serving the SODA API to this server.`,
        { ...err.data, reason: 'unknown_domain', dataset_id: datasetId },
        { cause: err },
      );
    }
    return notFound(
      refused
        ? `Dataset ${datasetId} not found on ${domain}: the host answered HTTP 403 with a gateway page instead of a Socrata error.`
        : `Dataset ${datasetId} not found on ${domain}.`,
      {
        ...err.data,
        domain,
        dataset_id: datasetId,
        ...(foundOn && !onThisPortal ? { found_on_domain: foundOn } : {}),
      },
      { cause: err },
    );
  }

  /**
   * One best-effort side request on a call that has already failed: a single
   * attempt outside `withRetry`, bounded by `min(capMs, the call's remaining
   * deadline)` and skipped when nothing is left. `read` turns the response
   * into the result. Any failure — the bound, a network error, `read`
   * throwing — resolves `undefined`, logged at debug as `failure`, so the
   * caller's original error stands; the caller's cancellation is rethrown.
   */
  private async sideRequest<R>(
    url: string,
    capMs: number,
    ctx: Context,
    read: (response: Response) => Promise<R | undefined>,
    failure: { message: string; datasetId: string },
  ): Promise<R | undefined> {
    const boundMs = Math.min(capMs, this.remainingMs(ctx));
    if (boundMs === 0) return;
    // A manual timer rather than AbortSignal.timeout: fake timers drive it in tests.
    const bound = new AbortController();
    const timer = setTimeout(() => bound.abort(), boundMs);
    try {
      const response = await fetch(url, {
        headers: this.buildHeaders(),
        signal: AbortSignal.any([ctx.signal, bound.signal]),
      });
      ctx.signal.throwIfAborted();
      const result = await read(response);
      ctx.signal.throwIfAborted();
      return result;
    } catch (err) {
      ctx.signal.throwIfAborted();
      ctx.log.debug(failure.message, { datasetId: failure.datasetId, error: String(err) });
      return;
    } finally {
      clearTimeout(timer);
    }
  }

  /** A failed diagnostic is inconclusive; only a successful row array proves query sensitivity. */
  private async acceptsBareRows(domain: string, datasetId: string, ctx: Context): Promise<boolean> {
    const url = new URL(`https://${domain}/resource/${datasetId}.json`);
    url.searchParams.set('$limit', '1');
    const accepted = await this.sideRequest(
      url.toString(),
      QUERY_DIAGNOSTIC_TIMEOUT_MS,
      ctx,
      async (response) => response.ok && ROW_ARRAY.matches(parseJsonBody(await response.text())),
      { message: 'Bare-row gateway diagnostic was inconclusive', datasetId },
    );
    return accepted ?? false;
  }

  /**
   * The SODA type of every field of a dataset — also its SoQL cast name — from
   * one bare `$limit=0` row request's `X-SODA2-Fields` / `X-SODA2-Types`
   * headers ({@link parseFieldTypes}). The request carries no clauses, so a
   * query the portal rejected cannot fail it. Undefined when it fails, or its
   * headers are missing or unpaired.
   */
  private readFieldTypes(
    domain: string,
    datasetId: string,
    ctx: Context,
  ): Promise<Map<string, string> | undefined> {
    const url = new URL(`https://${domain}/resource/${datasetId}.json`);
    url.searchParams.set('$limit', '0');
    return this.sideRequest(
      url.toString(),
      FIELD_TYPE_READ_TIMEOUT_MS,
      ctx,
      async (response) => {
        if (!response.ok) return;
        const fieldTypes = parseFieldTypes(response.headers);
        // The headers are the answer; the `[]` body is released unread.
        await response.body?.cancel();
        return fieldTypes;
      },
      { message: 'Field-type read failed', datasetId },
    );
  }

  /**
   * Best-effort Discovery `?ids=` lookup of the catalog record for a dataset
   * ID: the portal that catalogs it, its asset type, and the assets it is
   * built from. One {@link sideRequest} under {@link DISCOVERY_LOOKUP_TIMEOUT_MS};
   * any failure (timeout, 429, 5xx, malformed body, network) resolves
   * `undefined` so the caller's original failure stands unchanged. The
   * caller's cancellation is rethrown.
   */
  private lookupCatalogRecord(datasetId: string, ctx: Context): Promise<CatalogRecord | undefined> {
    const params = new URLSearchParams({ ids: datasetId, limit: '1' });
    return this.sideRequest(
      `${DISCOVERY_BASE}?${params.toString()}`,
      DISCOVERY_LOOKUP_TIMEOUT_MS,
      ctx,
      async (response) => {
        if (!response.ok) return;
        const raw = (await response.json()) as {
          results?: { resource?: Record<string, unknown>; metadata?: { domain?: unknown } }[];
        };
        const record = raw.results?.[0];
        if (!record) return;
        const domain = nonBlankString(record.metadata?.domain);
        const assetType = nonBlankString(record.resource?.type);
        const parentDatasetIds = catalogParentIds(record.resource?.parent_fxf);
        return {
          ...(domain ? { domain } : {}),
          ...(assetType ? { assetType } : {}),
          ...(parentDatasetIds ? { parentDatasetIds } : {}),
        };
      },
      { message: 'Discovery dataset-ID lookup failed', datasetId },
    );
  }

  /**
   * The `not_tabular` failure of an asset without queryable rows: a 2xx row
   * answer with no fields (a map, chart, calendar, or visualization), or
   * `refusal`, SODA's non-tabular 403 (a story, measure, file, or link),
   * whose `host` and `status` it keeps. One {@link lookupCatalogRecord} adds
   * the asset type and the IDs of the tables the asset is built from, when the
   * catalog lists them; without them the failure names the ID and host alone.
   * The refused request is never repeated.
   */
  private async nonTabularAssetError(
    host: string,
    datasetId: string,
    ctx: Context,
    refusal?: McpError,
  ): Promise<McpError> {
    const record = await this.lookupCatalogRecord(datasetId, ctx);
    ctx.signal.throwIfAborted();
    const assetType = record?.assetType;
    const [answer, typical] = refusal
      ? ['SODA refused row access', 'a story, file, link']
      : ['SODA answered with no fields', 'a map, chart'];
    return validationError(
      `${datasetId} on ${host} has no queryable rows: ${answer}${assetType ? `, and the Discovery catalog lists its asset type as ${assetType}` : `, as it does for ${typical}, or other non-tabular asset`}.`,
      {
        ...refusal?.data,
        host,
        reason: 'not_tabular',
        dataset_id: datasetId,
        ...(assetType ? { asset_type: assetType } : {}),
        ...(record?.parentDatasetIds ? { parent_dataset_ids: record.parentDatasetIds } : {}),
      },
      refusal ? { cause: refusal } : undefined,
    );
  }

  /**
   * A row query's `soql_error` with the columns its fix turns on, from one
   * {@link readFieldTypes}: on a type mismatch, the fields the select, where,
   * group, having, and order clauses name, with their SODA types
   * (`data.referenced_columns`); on an unknown column upstream names
   * (`data.column`), the field names that resemble it (`data.similar_columns`).
   * Any other code makes no request. When the read fails or nothing matches,
   * the error stands as it is.
   */
  private async soqlErrorWithColumns(
    err: McpError,
    domain: string,
    datasetId: string,
    query: QueryDatasetOptions,
    ctx: Context,
  ): Promise<McpError> {
    const { socrataCode, column } = err.data ?? {};
    const unknownColumn =
      socrataCode === 'query.soql.no-such-column' && typeof column === 'string'
        ? column
        : undefined;
    if (socrataCode !== 'query.soql.type-mismatch' && unknownColumn === undefined) return err;
    const fieldTypes = await this.readFieldTypes(domain, datasetId, ctx);
    if (!fieldTypes) return err;
    const columns =
      unknownColumn === undefined
        ? referencedColumns(
            [query.select, query.where, query.group, query.having, query.order],
            fieldTypes,
          )
        : similarColumns(unknownColumn, fieldTypes.keys());
    if (columns.length === 0) return err;
    return validationError(
      err.message,
      {
        ...err.data,
        [unknownColumn === undefined ? 'referenced_columns' : 'similar_columns']: columns,
      },
      { cause: err },
    );
  }

  /**
   * Search for datasets across all portals or scoped to one domain.
   * Uses the Socrata Discovery API. Each category and tag is its own
   * `categories` / `tags` param, which Discovery ORs; a comma-joined
   * `categories` value reads as one category name and matches nothing.
   * `limit` and `offset` are sent as given: the caller keeps them inside the
   * 10,000-match window Discovery serves.
   */
  async findDatasets(
    opts: FindDatasetsOptions,
    ctx: Context,
  ): Promise<{ results: DiscoveryResult[]; totalCount: number }> {
    const params = new URLSearchParams();
    if (opts.query) params.set('q', opts.query);
    if (opts.domain) {
      for (const [key, value] of Object.entries(discoveryScope(normalizeDomain(opts.domain)))) {
        params.set(key, value);
      }
    }
    for (const category of opts.categories ?? []) params.append('categories', category);
    for (const tag of opts.tags ?? []) params.append('tags', tag);
    if (opts.only) params.set('only', opts.only);
    if (opts.order) params.set('order', opts.order);
    params.set('limit', String(opts.limit ?? 10));
    if (opts.offset) params.set('offset', String(opts.offset));

    const url = `${DISCOVERY_BASE}?${params.toString()}`;
    ctx.log.debug('Discovery API search', { url: url.slice(0, 300) });

    const raw = await this.fetchJson<{
      results: unknown[];
      resultSetSize: number;
    }>(url, ctx);

    const results = (raw.results ?? []).map((r): DiscoveryResult => {
      const item = r as Record<string, unknown>;
      const resource = (item.resource ?? {}) as Record<string, unknown>;
      const classification = (item.classification ?? {}) as Record<string, unknown>;
      const metadata = (item.metadata ?? {}) as Record<string, unknown>;

      const id = String(resource.id ?? '');
      const domainCname = String(metadata.domain ?? '');
      const assetType = nonBlankString(resource.type);
      const parentDatasetIds = catalogParentIds(resource.parent_fxf);

      return {
        datasetId: id,
        domain: domainCname,
        name: String(resource.name ?? ''),
        ...(assetType ? { assetType } : {}),
        ...(parentDatasetIds ? { parentDatasetIds } : {}),
        ...(resource.description ? { description: String(resource.description) } : {}),
        ...(classification.domain_category
          ? { category: String(classification.domain_category) }
          : {}),
        tags: Array.isArray(classification.domain_tags)
          ? (classification.domain_tags as string[])
          : [],
        // `columns_field_name` holds the SoQL identifiers; `columns_name` holds
        // display labels, which SoQL rejects once they contain a space, so a
        // result without field names carries none rather than labels.
        columnNames: Array.isArray(resource.columns_field_name)
          ? (resource.columns_field_name as unknown[]).filter(
              (f): f is string =>
                typeof f === 'string' && f !== '' && !f.startsWith(COMPUTED_REGION_PREFIX),
            )
          : [],
        ...(resource.license ? { license: String(resource.license) } : {}),
        ...(resource.data_updated_at ? { dataUpdatedAt: String(resource.data_updated_at) } : {}),
        ...(typeof resource.page_views === 'object' &&
        resource.page_views !== null &&
        'page_views_total' in (resource.page_views as Record<string, unknown>)
          ? {
              viewCount: Number((resource.page_views as Record<string, unknown>).page_views_total),
            }
          : {}),
      };
    });

    return {
      results,
      totalCount: typeof raw.resultSetSize === 'number' ? raw.resultSetSize : results.length,
    };
  }

  /** Fetch full metadata and column schema for a dataset by ID. */
  async getDataset(domain: string, datasetId: string, ctx: Context): Promise<DatasetMetadata> {
    if (!DATASET_ID_PATTERN.test(datasetId)) {
      throw validationError(
        `Invalid dataset ID format: "${datasetId}". Expected pattern like kzjm-xkqj.`,
        { reason: 'invalid_id', datasetId },
      );
    }

    const host = normalizeDomain(domain);
    const url = `https://${host}/api/views/${datasetId}.json`;
    ctx.log.debug('Fetching dataset metadata', { domain: host, datasetId });

    const { body: raw } = await this.fetchDatasetJson<Record<string, unknown>>(
      url,
      host,
      datasetId,
      ctx,
      datasetMetadata(datasetId),
    );

    const rawColumns = Array.isArray(raw.columns) ? (raw.columns as unknown[]) : [];

    const columns: DatasetColumn[] = rawColumns
      .map((c): DatasetColumn | null => {
        const col = c as Record<string, unknown>;
        const fieldName = String(col.fieldName ?? col.name ?? '');
        const dataType = String(col.dataTypeName ?? col.renderTypeName ?? 'text');
        // Filter out computed region columns (geospatial join artifacts), but keep
        // actual geo-typed columns even when their fieldName uses a system prefix.
        if (fieldName.startsWith(COMPUTED_REGION_PREFIX)) return null;
        // Keep columns with empty fieldName only if they have a known geo type.
        if (!fieldName && !GEO_TYPES.has(dataType.toLowerCase())) return null;
        const cachedContents = (col.cachedContents ?? {}) as Record<string, unknown>;
        const nonNullCount = toFiniteNumber(cachedContents.non_null);
        return {
          fieldName: fieldName || dataType,
          dataType,
          ...(col.description ? { description: String(col.description) } : {}),
          ...(nonNullCount != null ? { nonNullCount } : {}),
        };
      })
      .filter((c): c is DatasetColumn => c !== null);

    const { rowCount, rowCountSource } = deriveRowCount(raw, rawColumns);
    const assetType = nonBlankString(raw.assetType);
    const attribution = nonBlankString(raw.attribution);
    const attributionLink = nonBlankString(raw.attributionLink);
    const customMetadata = customFields(raw.metadata);

    return {
      datasetId,
      // datasetMetadata() accepted it, so a differing `id` is a four-by-four from this host.
      ...(raw.id !== datasetId ? { canonicalDatasetId: String(raw.id) } : {}),
      domain: host,
      name: String(raw.name ?? ''),
      ...(attribution ? { attribution } : {}),
      ...(attributionLink ? { attributionLink } : {}),
      ...(customMetadata ? { customMetadata } : {}),
      ...(assetType ? { assetType } : {}),
      ...(raw.description ? { description: String(raw.description) } : {}),
      ...(raw.category ? { category: String(raw.category) } : {}),
      tags: Array.isArray(raw.tags) ? (raw.tags as string[]) : [],
      ...(raw.rowsUpdatedAt
        ? { dataUpdatedAt: new Date(Number(raw.rowsUpdatedAt) * 1000).toISOString() }
        : {}),
      ...(raw.license
        ? { license: String((raw.license as Record<string, unknown>).name ?? raw.license) }
        : {}),
      ...(rowCount != null ? { rowCount } : {}),
      ...(rowCountSource ? { rowCountSource } : {}),
      columns,
    };
  }

  /**
   * Assemble the SoQL query-string params shared by the single-page
   * ({@link queryDataset}) and staging ({@link fetchStagingRows}) fetch paths.
   * `$limit`/`$offset` are passed explicitly so each caller controls paging.
   */
  private buildQueryParams(
    opts: QueryDatasetOptions,
    limit: number,
    offset: number,
  ): URLSearchParams {
    const params = new URLSearchParams();
    if (opts.select) params.set('$select', opts.select);
    if (opts.search) params.set('$q', opts.search);
    if (opts.where) params.set('$where', opts.where);
    if (opts.group) params.set('$group', opts.group);
    if (opts.having) params.set('$having', opts.having);
    if (opts.order) params.set('$order', opts.order);
    params.set('$limit', String(limit));
    if (offset) params.set('$offset', String(offset));
    return params;
  }

  /** Execute a SoQL query against a dataset. */
  async queryDataset(opts: QueryDatasetOptions, ctx: Context): Promise<QueryResult> {
    if (!DATASET_ID_PATTERN.test(opts.datasetId)) {
      throw validationError(
        `Invalid dataset ID format: "${opts.datasetId}". Expected pattern like kzjm-xkqj.`,
        { reason: 'invalid_id', datasetId: opts.datasetId },
      );
    }

    const host = normalizeDomain(opts.domain);
    const limit = opts.limit ?? 100;
    const offset = opts.offset ?? 0;
    const params = this.buildQueryParams(opts, limit, offset);

    const dataUrl = `https://${host}/resource/${opts.datasetId}.json?${params.toString()}`;
    ctx.log.debug('SoQL query', { domain: host, datasetId: opts.datasetId });

    // Fetch data rows.
    const { body: rows, headers } = await this.fetchDatasetJson<Record<string, unknown>[]>(
      dataUrl,
      host,
      opts.datasetId,
      ctx,
      ROW_ARRAY,
      opts,
    );

    // A map, chart, calendar, or visualization answers with one `{}` per row
    // of its source table and no fields. A table names its fields even when
    // nothing matches or every projected value is null, so the empty header,
    // not the empty rows, is the signal — checked before the recount and the
    // staging copy would treat those objects as matching rows.
    if (sodaFields(headers)?.length === 0) {
      throw await this.nonTabularAssetError(host, opts.datasetId, ctx);
    }

    // Count the matching rows when the page cannot tell: it filled the limit
    // (more may match), or it came back empty past offset 0 (the offset may
    // have overshot a non-empty match).
    const totalCount =
      rows.length === limit || (rows.length === 0 && offset > 0)
        ? await this.countQueryRows(host, opts, ctx)
        : undefined;

    // Echo exactly what was sent — `$offset` rides along only when non-zero,
    // as in the request. A bare `$limit` is the default query.
    const sent = [...params.entries()];
    const fieldTypes = parseFieldTypes(headers);

    return {
      rows,
      rowCount: rows.length,
      domain: host,
      ...(totalCount != null ? { totalCount } : {}),
      assembledQuery: sent.some(([k]) => k !== '$limit')
        ? sent.map(([k, v]) => `${k}=${v}`).join(' ')
        : '(default — all columns, up to limit)',
      ...(fieldTypes ? { fieldTypes } : {}),
    };
  }

  /**
   * Count the rows the query returns as written — groups for a grouped query,
   * distinct values for a distinct select — by piping it into a count:
   * `$query=SELECT … WHERE … GROUP BY … HAVING … SEARCH '…' |> SELECT count(*) AS n`.
   * ORDER BY, LIMIT, and OFFSET are dropped; `search` becomes the SEARCH clause
   * (`$query` cannot be combined with `$q`). Best-effort under
   * {@link RECOUNT_TIMEOUT_MS}: any failure resolves `undefined`, except the
   * caller's cancellation.
   */
  private async countQueryRows(
    host: string,
    opts: QueryDatasetOptions,
    ctx: Context,
  ): Promise<number | undefined> {
    const clauses = [`SELECT ${opts.select ?? '*'}`];
    if (opts.where) clauses.push(`WHERE ${opts.where}`);
    if (opts.group) clauses.push(`GROUP BY ${opts.group}`);
    if (opts.having) clauses.push(`HAVING ${opts.having}`);
    if (opts.search) clauses.push(`SEARCH '${opts.search.replaceAll("'", "''")}'`);
    const params = new URLSearchParams({
      $query: `${clauses.join(' ')} |> SELECT count(*) AS n`,
    });
    try {
      const { body } = await this.fetchJsonResponse<{ n?: unknown }[]>(
        `https://${host}/resource/${opts.datasetId}.json?${params.toString()}`,
        ctx,
        ROW_ARRAY,
        RECOUNT_TIMEOUT_MS,
      );
      return toFiniteNumber(body[0]?.n);
    } catch (err) {
      ctx.signal.throwIfAborted();
      ctx.log.debug('Query recount failed; total count omitted', {
        datasetId: opts.datasetId,
        error: String(err),
      });
      return;
    }
  }

  /**
   * Fetch up to `maxRows` matching rows in one SODA request — the bounded copy
   * staged onto a DataCanvas for SQL: the caller's clauses and `$offset`, with
   * `$limit` = `maxRows` (SODA 2.1 sets no per-request ceiling). One request,
   * because SODA orders ties arbitrarily per request: `$offset` pages under a
   * non-unique order overlap and skip rows. No tiebreaker is added — an `:id`
   * order breaks grouped and aggregate queries (400) and `distinct` (500).
   * Bounded by what is left of the call's deadline, like every request.
   */
  async fetchStagingRows(
    opts: QueryDatasetOptions,
    maxRows: number,
    ctx: Context,
  ): Promise<Record<string, unknown>[]> {
    if (!DATASET_ID_PATTERN.test(opts.datasetId)) {
      throw validationError(
        `Invalid dataset ID format: "${opts.datasetId}". Expected pattern like kzjm-xkqj.`,
        { reason: 'invalid_id', datasetId: opts.datasetId },
      );
    }

    const host = normalizeDomain(opts.domain);
    const params = this.buildQueryParams(opts, maxRows, opts.offset ?? 0);
    ctx.log.debug('SoQL staging request', { domain: host, datasetId: opts.datasetId, maxRows });
    return await this.fetchJson<Record<string, unknown>[]>(
      `https://${host}/resource/${opts.datasetId}.json?${params.toString()}`,
      ctx,
      ROW_ARRAY,
    );
  }

  /**
   * List the curated well-known Socrata portals with live dataset counts.
   * Counts come from the TTL-cached Discovery catalog lookups; a portal whose
   * count has never resolved — its lookup failed, or the call's deadline came
   * first — carries `datasetCount: null` rather than failing the whole listing.
   */
  async listPortals(ctx: Context): Promise<PortalEntry[]> {
    if (Date.now() >= portalCountsNextRefreshAt) {
      if (portalCountsRefresh) {
        // Another call is already warming the cache: wait for it rather than
        // asking again. Its deadline started first, so it bounds this wait.
        // If that call's cancellation ends it, this call serves the counts
        // resolved so far (null for the rest) instead of that failure.
        await portalCountsRefresh.catch(() => ctx.signal.throwIfAborted());
      } else {
        portalCountsRefresh = this.refreshPortalCounts(ctx).finally(() => {
          portalCountsRefresh = undefined;
        });
        await portalCountsRefresh;
      }
    }
    return KNOWN_PORTALS.map((p) => ({
      ...p,
      datasetCount: portalCounts.get(p.domain) ?? null,
    }));
  }

  /**
   * Warm the portal-count cache: one `limit=0` Discovery catalog query per
   * known domain (`resultSetSize` is the count of dataset-type assets).
   * Per-domain failures are logged and skipped — last-known-good values are
   * retained. A refresh that resolves nothing schedules a short retry instead
   * of holding an empty cache for the full TTL. The call's deadline stops the
   * refresh the same way, leaving the counts not yet fetched as they were and
   * the cache due for the next call. Caller cancellation fails it.
   */
  private async refreshPortalCounts(ctx: Context): Promise<void> {
    const domains = KNOWN_PORTALS.map((p) => p.domain);
    ctx.log.info('Refreshing portal dataset counts', { domains: domains.length });

    let fetched = 0;
    let expired = false;
    for (let i = 0; i < domains.length && !expired; i += PORTAL_COUNT_CONCURRENCY) {
      const chunk = domains.slice(i, i + PORTAL_COUNT_CONCURRENCY);
      await Promise.all(
        chunk.map(async (domain) => {
          try {
            portalCounts.set(domain, await this.fetchPortalDatasetCount(domain, ctx));
            fetched++;
          } catch (err) {
            ctx.signal.throwIfAborted();
            if (isDeadlineExpiry(err)) {
              expired = true;
              return;
            }
            ctx.log.warning('Portal dataset count fetch failed', {
              domain,
              error: String(err),
            });
          }
        }),
      );
    }

    if (expired) {
      ctx.log.warning("Portal dataset count refresh stopped at the call's deadline", {
        fetched,
        unrefreshed: domains.length - fetched,
      });
      return;
    }

    portalCountsNextRefreshAt =
      Date.now() + (fetched > 0 ? PORTAL_COUNT_TTL_MS : PORTAL_COUNT_RETRY_MS);
    ctx.log.info('Portal dataset counts refreshed', {
      fetched,
      failed: domains.length - fetched,
    });
  }

  /**
   * Count dataset-type assets on one portal via the Discovery catalog, in the
   * same portal scope a domain-scoped {@link findDatasets} search uses, so the
   * two agree.
   */
  private async fetchPortalDatasetCount(domain: string, ctx: Context): Promise<number> {
    const params = new URLSearchParams({ ...discoveryScope(domain), only: 'dataset', limit: '0' });
    const raw = await this.fetchJson<{ resultSetSize?: number }>(
      `${DISCOVERY_BASE}?${params.toString()}`,
      ctx,
    );
    if (typeof raw.resultSetSize !== 'number' || !Number.isFinite(raw.resultSetSize)) {
      throw serviceUnavailable('Discovery catalog count response missing resultSetSize.', {
        domain,
      });
    }
    return raw.resultSetSize;
  }
}

// --- Init/accessor pattern ---

let _service: SocrataService | undefined;

export function initSocrataService(): void {
  _service = new SocrataService();
}

export function getSocrataService(): SocrataService {
  if (!_service) {
    throw new Error('SocrataService not initialized — call initSocrataService() in setup()');
  }
  return _service;
}
