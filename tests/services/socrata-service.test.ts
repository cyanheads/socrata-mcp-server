/**
 * @fileoverview Tests for the SocrataService fetch layer — SODA error-shape
 * detection in fetchJson (both `code` and `errorCode` families, app-token 403
 * discrimination), the keyless degradation + retry on an invalid app token, the
 * Discovery portal scope in findDatasets (alias join + search_context), the
 * bounded `$query` recount in queryDataset, the TTL-cached per-portal dataset
 * counts in listPortals (same scope), row-count derivation from column-level
 * cachedContents in getDataset, status-based 404/429 classification with Retry-After honoring,
 * the not_found cross-portal Discovery lookup, domain normalization, and hosts
 * that do not serve the SODA API (DNS ENOTFOUND, gateway 403s, redirects to a
 * body that is not the dataset or row array requested) against the retry boundary.
 * Stubs `globalThis.fetch` so the real classification and retry paths execute.
 * @module tests/services/socrata-service.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { portalsResource } from '@/mcp-server/resources/definitions/portals.resource.js';
import { listPortals } from '@/mcp-server/tools/definitions/list-portals.tool.js';
import { KNOWN_PORTAL_COUNT } from '@/services/socrata/known-portals.js';
import {
  normalizeDomain,
  resetPortalCountCache,
  SocrataService,
} from '@/services/socrata/socrata-service.js';
import {
  IJZP_FIELDS,
  IJZP_TYPES,
  IPU4_FIELDS,
  IPU4_TYPES,
  noSuchColumn,
  SOQL_400,
} from './soql-captures.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: vi.fn(),
}));

import { getServerConfig } from '@/config/server-config.js';

const mockGetServerConfig = getServerConfig as ReturnType<typeof vi.fn>;

/** Build a JSON Response with the given status. */
function jsonResponse(
  body: unknown,
  status: number,
  statusText: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

/** An HTML page like the ones non-Socrata hosts answer with. */
const HTML_PAGE =
  '<!DOCTYPE html>\n<html lang="en"><head><title>Page</title></head><body>x</body></html>';

/** Build an HTML Response with the given status. */
function htmlResponse(status: number, statusText: string, headers: Record<string, string> = {}) {
  return new Response(HTML_PAGE, {
    status,
    statusText,
    headers: { 'Content-Type': 'text/html; charset=utf-8', ...headers },
  });
}

/**
 * A Response as `fetch` returns it after following redirects to `finalUrl`.
 * The constructor cannot set `url`/`redirected`, so they are defined on the
 * real Response instance.
 */
function redirectedResponse(res: Response, finalUrl: string): Response {
  Object.defineProperty(res, 'url', { value: finalUrl });
  Object.defineProperty(res, 'redirected', { value: true });
  return res;
}

/** Origin of a recorded fetch input — compared exactly, never by prefix. */
const originOf = (input: unknown) => new URL(String(input)).origin;

const DISCOVERY_ORIGIN = 'https://api.us.socrata.com';
const EU_DISCOVERY_ORIGIN = 'https://api.eu.socrata.com';
const DISCOVERY_ORIGINS = new Set([DISCOVERY_ORIGIN, EU_DISCOVERY_ORIGIN]);

/** A Discovery `?ids=` response naming the portal that holds a dataset. */
function discoveryIdsResponse(domain?: string, id = 'erm2-nwe9'): Response {
  return jsonResponse(
    {
      results: domain ? [{ resource: { id, name: 'X' }, metadata: { domain } }] : [],
      resultSetSize: domain ? 1 : 0,
    },
    200,
    'OK',
  );
}

/** Capture the rejection of a promise as an McpError. */
async function rejectionOf(promise: Promise<unknown>): Promise<McpError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof McpError) return err;
    throw new Error(`Expected an McpError, got ${String(err)}`);
  }
  throw new Error('Expected the promise to reject.');
}

describe('SocrataService.fetchJson error classification', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('characterizes generic row permission failures without probing Discovery', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(
        jsonResponse(
          { code: 'permission_denied', error: true, message: 'Permission denied' },
          403,
          'Forbidden',
        ),
      ),
    );
    const err = await rejectionOf(
      svc.queryDataset(
        { domain: 'data.cityofnewyork.us', datasetId: 'smk3-tmxj' },
        createMockContext(),
      ),
    );
    expect(err.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(err.data?.reason).toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('classifies the non-tabular HTTP 403 marker without a retry (#42)', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(
        jsonResponse(
          { error: true, message: 'no row or column access to non-tabular tables' },
          403,
          'Forbidden',
        ),
      ),
    );
    const err = await rejectionOf(
      svc.queryDataset(
        { domain: 'data.cityofnewyork.us', datasetId: 'smk3-tmxj' },
        createMockContext(),
      ),
    );
    expect(err.data).toMatchObject({ reason: 'not_tabular', status: 403 });
    expect(err.message).toContain('no queryable rows');
    // The 403 is requested once; the one other request is the Discovery lookup (#74).
    const sodaCalls = fetchSpy.mock.calls.filter((c) => !DISCOVERY_ORIGINS.has(originOf(c[0])));
    expect(sodaCalls).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('maps a 400 query-coordinator body (errorCode key) to soql_error with the upstream message', async () => {
    // Real upstream shape from data.cityofchicago.org — this family uses `errorCode`.
    fetchSpy.mockResolvedValue(
      jsonResponse(
        {
          message:
            'Query coordinator error: query.soql.no-such-column; No such column: no_such_column',
          errorCode: 'query.soql.no-such-column',
          data: { column: 'no_such_column' },
        },
        400,
        'Bad Request',
      ),
    );

    const ctx = createMockContext();
    await expect(
      svc.queryDataset(
        { domain: 'data.cityofchicago.org', datasetId: 'ijzp-q8t2', where: 'no_such_column = 1' },
        ctx,
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('No such column: no_such_column'),
      data: { reason: 'soql_error', socrataCode: 'query.soql.no-such-column' },
    });
  });

  it('maps a 400 compiler body (code key) to soql_error with the upstream message', async () => {
    // Real upstream shape — the SoQL compiler family uses `code`.
    fetchSpy.mockResolvedValue(
      jsonResponse(
        {
          code: 'query.compiler.malformed',
          error: true,
          message: 'Could not parse SoQL query "select * where INVALID SOQL"',
          data: {},
        },
        400,
        'Bad Request',
      ),
    );

    const ctx = createMockContext();
    await expect(
      svc.queryDataset(
        { domain: 'data.cityofchicago.org', datasetId: 'ijzp-q8t2', where: 'INVALID SOQL' },
        ctx,
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('Could not parse SoQL query'),
      data: { reason: 'soql_error', socrataCode: 'query.compiler.malformed' },
    });
  });

  it('keeps the generic Forbidden path for a 403 permission_denied that does not mention the app token', async () => {
    const body = {
      code: 'permission_denied',
      error: true,
      message: 'You do not have permission to view this dataset',
    };
    fetchSpy.mockResolvedValue(jsonResponse(body, 403, 'Forbidden'));

    const ctx = createMockContext();
    let thrown: McpError | undefined;
    try {
      await svc.getDataset('data.cityofchicago.org', 'ijzp-q8t2', ctx);
    } catch (err) {
      thrown = err as McpError;
    }

    if (!(thrown instanceof McpError)) throw new Error('Expected an McpError.');
    expect(thrown.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(thrown.data).toMatchObject({
      status: 403,
      body: JSON.stringify(body),
    });
    expect((thrown.data as Record<string, unknown>).reason).toBeUndefined();
  });
});

describe('SocrataService.fetchJson keyless degradation on invalid app token (#23)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const sentinelToken = 'secret-sentinel-token-abc123';

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({
      appToken: sentinelToken,
      defaultDomain: 'data.seattle.gov',
    });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  /** Read the X-App-Token header off a recorded fetch call. */
  function tokenHeaderOf(call: unknown[]): string | undefined {
    const headers = (call[1] as RequestInit | undefined)?.headers as
      | Record<string, string>
      | undefined;
    return headers?.['X-App-Token'];
  }

  const invalidTokenResponse = () =>
    jsonResponse(
      { code: 'permission_denied', error: true, message: 'Invalid app_token specified' },
      403,
      'Forbidden',
    );

  it('degrades to keyless and retries when the configured token is rejected — the call succeeds', async () => {
    // Fresh instance so appTokenDisabled starts false.
    const svc = new SocrataService();
    // First (tokened) attempt is rejected; the keyless retry succeeds.
    fetchSpy
      .mockResolvedValueOnce(invalidTokenResponse())
      .mockResolvedValueOnce(
        jsonResponse(
          { id: 'kzjm-xkqj', name: 'Seattle Real Time Fire 911 Calls', columns: [] },
          200,
          'OK',
        ),
      );

    const ctx = createMockContext();
    const warnSpy = vi.spyOn(ctx.log, 'warning');

    // Before the fix this rejected with a configurationError; now it resolves keyless.
    const meta = await svc.getDataset('data.seattle.gov', 'kzjm-xkqj', ctx);
    expect(meta.datasetId).toBe('kzjm-xkqj');

    // Two fetches: the rejected tokened attempt, then the keyless retry.
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(tokenHeaderOf(fetchSpy.mock.calls[0] ?? [])).toBe(sentinelToken);
    expect(tokenHeaderOf(fetchSpy.mock.calls[1] ?? [])).toBeUndefined();

    // Exactly one WARN, and it never carries the token value.
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(sentinelToken);
  });

  it('warns once and stays keyless across later calls after the token is disabled', async () => {
    const svc = new SocrataService();
    // Any tokened attempt is rejected; any keyless attempt succeeds.
    fetchSpy.mockImplementation((_url, init) => {
      const headers = (init as RequestInit | undefined)?.headers as
        | Record<string, string>
        | undefined;
      return Promise.resolve(
        headers?.['X-App-Token']
          ? invalidTokenResponse()
          : jsonResponse({ id: 'kzjm-xkqj', name: 'X', columns: [] }, 200, 'OK'),
      );
    });

    const ctx = createMockContext();
    const warnSpy = vi.spyOn(ctx.log, 'warning');

    await svc.getDataset('data.seattle.gov', 'kzjm-xkqj', ctx);
    await svc.getDataset('data.seattle.gov', 'kzjm-xkqj', ctx);
    await svc.getDataset('data.seattle.gov', 'kzjm-xkqj', ctx);

    // First call disables the token (one 403 + one keyless retry); every later
    // request skips the token outright, so no further 403 and no second warning.
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const tokenedCalls = fetchSpy.mock.calls.filter((c) => tokenHeaderOf(c) !== undefined);
    expect(tokenedCalls).toHaveLength(1);
  });

  it('leaves a keyless request (no configured token) on the generic Forbidden path', async () => {
    // No token configured: an app-token 403 is a genuine permissions failure, not
    // a degradable optional credential — it must surface, not silently retry.
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    const svc = new SocrataService();
    fetchSpy.mockResolvedValue(invalidTokenResponse());

    const ctx = createMockContext();
    const warnSpy = vi.spyOn(ctx.log, 'warning');

    await expect(svc.getDataset('data.seattle.gov', 'kzjm-xkqj', ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.Forbidden,
    });
    // No token to degrade → no retry, no degradation warning.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('SocrataService.findDatasets Discovery domain alias expansion (#21)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  /** The `domains` query param on the recorded Discovery request. */
  function domainsParam(): string | null {
    return new URL(String(fetchSpy.mock.calls[0]?.[0])).searchParams.get('domains');
  }

  it('comma-joins the known alias so a Seattle-scoped search covers both tenants', async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ results: [], resultSetSize: 0 }, 200, 'OK'));

    const ctx = createMockContext();
    await svc.findDatasets({ domain: 'data.seattle.gov', query: 'fire' }, ctx);

    // Before the fix this was just 'data.seattle.gov' (zero Discovery members);
    // the alias join is what surfaces cos-data.seattle.gov's datasets.
    expect(domainsParam()).toBe('data.seattle.gov,cos-data.seattle.gov');
  });

  it('passes a domain with no known alias through unchanged', async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ results: [], resultSetSize: 0 }, 200, 'OK'));

    const ctx = createMockContext();
    await svc.findDatasets({ domain: 'data.cityofchicago.org' }, ctx);

    expect(domainsParam()).toBe('data.cityofchicago.org');
  });

  it('omits the domains filter entirely for an unscoped search', async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ results: [], resultSetSize: 0 }, 200, 'OK'));

    const ctx = createMockContext();
    await svc.findDatasets({ query: 'fire' }, ctx);

    expect(domainsParam()).toBeNull();
    expect(
      new URL(String(fetchSpy.mock.calls[0]?.[0])).searchParams.get('search_context'),
    ).toBeNull();
  });

  it.each(['data.austintexas.gov', 'data.illinois.gov', 'data.mesaaz.gov', 'data.sf.gov'])(
    'sets search_context so a scoped search covers what %s federates (#36)',
    async (domain) => {
      // Live 2026-09-22: `domains=<domain>&only=dataset` alone answers 0 (Austin,
      // Illinois), 18 (Mesa), 4 (SF); adding `search_context=<domain>` answers
      // 710, 297, 321, 666 — the datasets each portal federates from its data-hub
      // tenant, reported under the portal's own domain.
      fetchSpy.mockResolvedValue(jsonResponse({ results: [], resultSetSize: 0 }, 200, 'OK'));

      await svc.findDatasets({ domain, query: 'permits' }, createMockContext());

      const params = new URL(String(fetchSpy.mock.calls[0]?.[0])).searchParams;
      expect(params.get('search_context')).toBe(domain);
      // The domains filter itself is unchanged for an unaliased portal.
      expect(params.get('domains')).toBe(domain);
    },
  );

  it('sets search_context to the caller domain, not an alias, on an aliased portal', async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ results: [], resultSetSize: 0 }, 200, 'OK'));

    await svc.findDatasets({ domain: 'https://DATA.SEATTLE.GOV/' }, createMockContext());

    const params = new URL(String(fetchSpy.mock.calls[0]?.[0])).searchParams;
    expect(params.get('domains')).toBe('data.seattle.gov,cos-data.seattle.gov');
    expect(params.get('search_context')).toBe('data.seattle.gov');
  });

  it('surfaces results Discovery reports under the alias domain', async () => {
    // The wanted dataset is indexed under cos-data.seattle.gov even though the
    // caller scoped to data.seattle.gov — the alias join is what returns it.
    fetchSpy.mockResolvedValue(
      jsonResponse(
        {
          results: [
            {
              resource: { id: 'kzjm-xkqj', name: 'Seattle Real Time Fire 911 Calls' },
              metadata: { domain: 'cos-data.seattle.gov' },
              classification: {},
            },
          ],
          resultSetSize: 1,
        },
        200,
        'OK',
      ),
    );

    const ctx = createMockContext();
    const { results, totalCount } = await svc.findDatasets(
      { domain: 'data.seattle.gov', query: 'fire' },
      ctx,
    );

    expect(totalCount).toBe(1);
    expect(results[0]?.datasetId).toBe('kzjm-xkqj');
    expect(results[0]?.domain).toBe('cos-data.seattle.gov');
  });
});

describe('SocrataService.queryDataset recount of the query as written (#50, #52)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  const atLimitRows = Array.from({ length: 5 }, (_, i) => ({
    primary_type: `TYPE_${i}`,
    n: String(1000 - i),
  }));

  const ok = (body: unknown) => jsonResponse(body, 200, 'OK');

  /** The query-string params of the `index`th request the call sent. */
  const sentParams = (index: number) =>
    new URL(String(fetchSpy.mock.calls[index]?.[0])).searchParams;

  const NYC = { domain: 'data.cityofnewyork.us', datasetId: '43nn-pn8j' };

  it.each([
    [
      'a distinct select',
      { select: 'distinct boro' },
      'SELECT distinct boro |> SELECT count(*) AS n',
    ],
    [
      'an ungrouped aggregate',
      { select: 'count(*) as n' },
      'SELECT count(*) as n |> SELECT count(*) AS n',
    ],
    [
      'a grouped query with where, having, and order',
      {
        select: 'boro, count(*) AS n',
        where: "grade='A'",
        group: 'boro',
        having: 'n > 1000',
        order: 'n DESC',
      },
      "SELECT boro, count(*) AS n WHERE grade='A' GROUP BY boro HAVING n > 1000 |> SELECT count(*) AS n",
    ],
    [
      'a plain row query, select omitted',
      { where: "boro='Manhattan'", order: 'camis' },
      "SELECT * WHERE boro='Manhattan' |> SELECT count(*) AS n",
    ],
    [
      'a search, its apostrophe doubled',
      { search: "mcdonald's", where: "boro='Queens'" },
      "SELECT * WHERE boro='Queens' SEARCH 'mcdonald''s' |> SELECT count(*) AS n",
    ],
  ])(
    'recounts %s through one $query pipe, without $q, $order, $limit, or $offset',
    async (_l, clauses, query) => {
      fetchSpy.mockResolvedValueOnce(ok(atLimitRows)).mockResolvedValueOnce(ok([{ n: '6' }]));

      const result = await svc.queryDataset(
        { ...NYC, ...clauses, limit: 5, offset: 10 },
        createMockContext(),
      );

      expect(result.totalCount).toBe(6);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(new URL(String(fetchSpy.mock.calls[1]?.[0])).pathname).toBe(
        '/resource/43nn-pn8j.json',
      );
      expect([...sentParams(1).keys()]).toEqual(['$query']);
      expect(sentParams(1).get('$query')).toBe(query);
    },
  );

  it('returns the count even when it equals the rows returned (#50 repro 2)', async () => {
    fetchSpy.mockResolvedValueOnce(ok([{ n: '294578' }])).mockResolvedValueOnce(ok([{ n: '1' }]));

    const result = await svc.queryDataset(
      { ...NYC, select: 'count(*) as n', limit: 1 },
      createMockContext(),
    );

    expect(result).toMatchObject({ rowCount: 1, totalCount: 1 });
  });

  it('recounts an empty page past offset 0 (#52)', async () => {
    fetchSpy.mockResolvedValueOnce(ok([])).mockResolvedValueOnce(ok([{ n: '108992' }]));

    const result = await svc.queryDataset(
      { ...NYC, where: "boro='Manhattan'", limit: 2, offset: 999_999 },
      createMockContext(),
    );

    expect(result).toMatchObject({ rowCount: 0, totalCount: 108_992 });
    expect(sentParams(1).get('$query')).toBe(
      "SELECT * WHERE boro='Manhattan' |> SELECT count(*) AS n",
    );
  });

  it('reports a zero count on an empty page past offset 0', async () => {
    fetchSpy.mockResolvedValueOnce(ok([])).mockResolvedValueOnce(ok([{ n: '0' }]));

    const result = await svc.queryDataset(
      { ...NYC, where: "boro='Atlantis'", limit: 2, offset: 10 },
      createMockContext(),
    );

    expect(result).toMatchObject({ rowCount: 0, totalCount: 0 });
  });

  it.each([
    ['an empty page at offset 0', [], { where: "boro='Atlantis'", limit: 2 }],
    ['a page under the limit', [{ boro: 'Bronx' }], { limit: 2, offset: 4 }],
  ])('sends no recount for %s', async (_l, rows, clauses) => {
    fetchSpy.mockResolvedValue(ok(rows));

    const result = await svc.queryDataset({ ...NYC, ...clauses }, createMockContext());

    expect(result.totalCount).toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('omits the count when the recount answers without a numeric n', async () => {
    fetchSpy.mockResolvedValueOnce(ok(atLimitRows)).mockResolvedValueOnce(ok([]));

    const result = await svc.queryDataset({ ...NYC, limit: 5 }, createMockContext());

    expect(result.rowCount).toBe(5);
    expect(result.totalCount).toBeUndefined();
  });

  describe('bounds: one attempt, min(15 s, the call deadline), cancellation kept', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('makes one recount attempt on a 503 and returns the query without a count', async () => {
      fetchSpy
        .mockResolvedValueOnce(ok(atLimitRows))
        .mockImplementation(() =>
          Promise.resolve(new Response('busy', { status: 503, statusText: 'Busy' })),
        );

      const { state, outcome } = track(svc.queryDataset({ ...NYC, limit: 5 }, createMockContext()));
      await vi.advanceTimersByTimeAsync(0);

      expect(state.settled).toBe(true);
      const { value } = await outcome;
      expect(value).toMatchObject({ rowCount: 5 });
      expect(value).not.toHaveProperty('totalCount');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('repeats a recount whose app token is refused once, keyless, with no retries', async () => {
      mockGetServerConfig.mockReturnValue({
        appToken: 'sentinel-token',
        defaultDomain: 'data.seattle.gov',
      });
      // A fresh instance, so the token starts enabled.
      const tokened = new SocrataService();
      fetchSpy
        .mockResolvedValueOnce(ok(atLimitRows))
        .mockResolvedValueOnce(
          jsonResponse(
            { code: 'permission_denied', error: true, message: 'Invalid app_token specified' },
            403,
            'Forbidden',
          ),
        )
        .mockImplementation(() =>
          Promise.resolve(new Response('busy', { status: 503, statusText: 'Busy' })),
        );

      const { state, outcome } = track(
        tokened.queryDataset({ ...NYC, limit: 5 }, createMockContext()),
      );
      await vi.advanceTimersByTimeAsync(0);

      expect(state.settled).toBe(true);
      const { value } = await outcome;
      expect(value).toMatchObject({ rowCount: 5 });
      expect(value).not.toHaveProperty('totalCount');
      await vi.advanceTimersByTimeAsync(30_000);
      // The page, the refused recount, and its one keyless repeat.
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      const keyless = fetchSpy.mock.calls[2]?.[1] as RequestInit | undefined;
      expect(keyless?.headers).not.toHaveProperty('X-App-Token');
      expect(sentParams(2).has('$query')).toBe(true);
    });

    it('cuts a hung recount at 15 s and returns the query without a count', async () => {
      fetchSpy.mockResolvedValueOnce(ok(atLimitRows)).mockImplementation(hangUntilAborted);

      const { state, outcome } = track(svc.queryDataset({ ...NYC, limit: 5 }, createMockContext()));
      await vi.advanceTimersByTimeAsync(14_999);
      expect(state.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(state.settled).toBe(true);
      const { value } = await outcome;
      expect(value).toMatchObject({ rowCount: 5 });
      expect(value).not.toHaveProperty('totalCount');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('cuts the recount at what is left of the call deadline when that is under 15 s', async () => {
      // The page takes 40 s, leaving the recount 10 s.
      fetchSpy
        .mockImplementationOnce(answerAfter(40_000, () => ok(atLimitRows)))
        .mockImplementation(hangUntilAborted);

      const { state, outcome } = track(svc.queryDataset({ ...NYC, limit: 5 }, createMockContext()));
      await vi.advanceTimersByTimeAsync(49_999);
      expect(state.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(state.settled).toBe(true);
      const { value } = await outcome;
      expect(value).toMatchObject({ rowCount: 5 });
      expect(value).not.toHaveProperty('totalCount');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('fails as cancelled when the caller aborts during the recount', async () => {
      const controller = new AbortController();
      const cancellation = new DOMException('Caller cancelled the recount', 'AbortError');
      fetchSpy.mockResolvedValueOnce(ok(atLimitRows)).mockImplementation((input, init) => {
        controller.abort(cancellation);
        return hangUntilAborted(input, init);
      });

      const { outcome } = track(
        svc.queryDataset({ ...NYC, limit: 5 }, createMockContext({ signal: controller.signal })),
      );
      await vi.advanceTimersByTimeAsync(0);

      expect((await outcome).error).toBe(cancellation);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
  });
});

describe('SocrataService.queryDataset assembledQuery paging (#24)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
    // One row under a limit of 2 — no recount request, so every call is the data page.
    fetchSpy.mockImplementation(() =>
      Promise.resolve(
        jsonResponse([{ id: '28545', primary_type: 'THEFT', year: '2025' }], 200, 'OK'),
      ),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  const repro = {
    domain: 'data.cityofchicago.org',
    datasetId: 'ijzp-q8t2',
    select: 'id,primary_type,year',
    where: 'year=2025',
    order: 'id ASC',
    limit: 2,
  };

  /** The outbound data-page URL, decoded for readable assertions. */
  const dataUrl = () =>
    decodeURIComponent(String(fetchSpy.mock.calls[0]?.[0])).replaceAll('+', ' ');

  it('ends with $limit and $offset when offset > 0', async () => {
    const result = await svc.queryDataset({ ...repro, offset: 2 }, createMockContext());

    expect(result.assembledQuery).toBe(
      '$select=id,primary_type,year $where=year=2025 $order=id ASC $limit=2 $offset=2',
    );
    expect(dataUrl()).toContain('$offset=2');
  });

  it('omits $offset when offset is 0 or omitted — never $offset=0', async () => {
    const zero = await svc.queryDataset({ ...repro, offset: 0 }, createMockContext());
    const omitted = await svc.queryDataset(repro, createMockContext());

    for (const result of [zero, omitted]) {
      expect(result.assembledQuery).toBe(
        '$select=id,primary_type,year $where=year=2025 $order=id ASC $limit=2',
      );
    }
    for (const call of fetchSpy.mock.calls) {
      expect(String(call[0])).not.toContain('offset');
    }
  });

  it('reports $limit and $offset rather than the default placeholder when offset is the only clause', async () => {
    const result = await svc.queryDataset(
      { domain: 'data.cityofchicago.org', datasetId: 'ijzp-q8t2', limit: 2, offset: 4 },
      createMockContext(),
    );

    expect(result.assembledQuery).toBe('$limit=2 $offset=4');
  });

  it('keeps the default placeholder when no clause and no offset is sent (regression)', async () => {
    const result = await svc.queryDataset(
      { domain: 'data.cityofchicago.org', datasetId: 'ijzp-q8t2', limit: 2 },
      createMockContext(),
    );

    expect(result.assembledQuery).toBe('(default — all columns, up to limit)');
  });

  it('carries $offset alongside $group/$having on a grouped query; the recount sends none', async () => {
    const result = await svc.queryDataset(
      {
        domain: 'data.cityofchicago.org',
        datasetId: 'ijzp-q8t2',
        select: 'primary_type, count(*) as n',
        group: 'primary_type',
        having: 'count(*) > 10',
        order: 'n DESC',
        limit: 1,
        offset: 5,
      },
      createMockContext(),
    );

    expect(result.assembledQuery).toBe(
      '$select=primary_type, count(*) as n $group=primary_type $having=count(*) > 10 $order=n DESC $limit=1 $offset=5',
    );
    expect(dataUrl()).toContain('$offset=5');
    // The page filled limit 1, so the group count follows: one $query, no paging params.
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect([...new URL(String(fetchSpy.mock.calls[1]?.[0])).searchParams.keys()]).toEqual([
      '$query',
    ]);
  });
});

describe('SocrataService.queryDataset SODA field types (#25)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  const rows = [{ id: '1', primary_type: 'HOMICIDE', year: '2025' }];
  const query = () =>
    svc.queryDataset(
      { domain: 'data.cityofchicago.org', datasetId: 'ijzp-q8t2', limit: 10 },
      createMockContext(),
    );

  it('maps each X-SODA2-Fields name to its X-SODA2-Types type, aliases and aggregates included', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse(rows, 200, 'OK', {
        'X-SODA2-Fields': '["id","primary_type","year","date","arrest","n"]',
        'X-SODA2-Types': '["number","text","number","floating_timestamp","boolean","number"]',
      }),
    );

    const result = await query();

    expect(result.fieldTypes).toEqual(
      new Map([
        ['id', 'number'],
        ['primary_type', 'text'],
        ['year', 'number'],
        ['date', 'floating_timestamp'],
        ['arrest', 'boolean'],
        ['n', 'number'],
      ]),
    );
  });

  it.each(['["id","id","year","missing"]', '["id","a","b","c"]'])(
    'retains header width without types or dense rows (%s)',
    async (fields) => {
      fetchSpy.mockResolvedValue(jsonResponse(rows, 200, 'OK', { 'X-SODA2-Fields': fields }));
      expect((await query()).fieldCount).toBe(4);
    },
  );

  it('leaves fieldTypes unset when X-SODA2-Types is missing', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse(rows, 200, 'OK', { 'X-SODA2-Fields': '["id","primary_type","year"]' }),
    );

    const result = await query();

    expect(result.fieldTypes).toBeUndefined();
    expect(result.rows).toEqual(rows);
  });

  it('leaves fieldTypes unset when the field and type counts differ', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse(rows, 200, 'OK', {
        'X-SODA2-Fields': '["id","primary_type","year"]',
        'X-SODA2-Types': '["number","text"]',
      }),
    );

    expect((await query()).fieldTypes).toBeUndefined();
  });

  it('leaves fieldTypes unset when a header is not a JSON string array', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse(rows, 200, 'OK', {
        'X-SODA2-Fields': 'id,primary_type,year',
        'X-SODA2-Types': '["number","text","number"]',
      }),
    );

    expect((await query()).fieldTypes).toBeUndefined();
  });
});

describe('SocrataService.queryDataset on an asset SODA answers with no fields (#64)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  /** A map or chart's row endpoint as live: 200, empty field headers, one `{}` per source row. */
  const emptyFieldsPage = (rowCount: number) =>
    jsonResponse(
      Array.from({ length: rowCount }, () => ({})),
      200,
      'OK',
      { 'X-SODA2-Fields': '[]', 'X-SODA2-Types': '[]' },
    );

  /** A Discovery `?ids=` answer whose one record carries `resource` fields beside its id. */
  const catalogRecord = (resource: Record<string, unknown>, id = 'a7mk-8suc') =>
    jsonResponse(
      {
        results: [
          { resource: { id, name: 'X', ...resource }, metadata: { domain: 'data.nj.gov' } },
        ],
        resultSetSize: 1,
      },
      200,
      'OK',
    );

  /**
   * Serve SODA row requests from `page`, the `$query` recount with 1154 (the
   * map's live source-row count), and Discovery with `discovery`.
   */
  function route(
    page: () => Response,
    discovery: (input: unknown, init?: RequestInit) => Promise<Response> = () =>
      Promise.resolve(catalogRecord({ type: 'map', parent_fxf: ['t6tk-mr48'] })),
  ) {
    fetchSpy.mockImplementation((input, init) => {
      if (DISCOVERY_ORIGINS.has(originOf(input))) return discovery(input, init);
      return Promise.resolve(
        new URL(String(input)).searchParams.has('$query')
          ? jsonResponse([{ n: '1154' }], 200, 'OK', {
              'X-SODA2-Fields': '["n"]',
              'X-SODA2-Types': '["number"]',
            })
          : page(),
      );
    });
  }

  const discoveryCalls = () =>
    fetchSpy.mock.calls.filter((c) => DISCOVERY_ORIGINS.has(originOf(c[0])));
  const recountCalls = () =>
    fetchSpy.mock.calls.filter(
      (c) =>
        !DISCOVERY_ORIGINS.has(originOf(c[0])) && new URL(String(c[0])).searchParams.has('$query'),
    );

  const MAP = { domain: 'data.nj.gov', datasetId: 'a7mk-8suc', limit: 2 };

  it('fails a map’s field-less rows as not_tabular naming its type and parent, before any recount', async () => {
    route(() => emptyFieldsPage(2));

    const err = await rejectionOf(svc.queryDataset(MAP, createMockContext()));

    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toEqual({
      reason: 'not_tabular',
      host: 'data.nj.gov',
      dataset_id: 'a7mk-8suc',
      asset_type: 'map',
      parent_dataset_ids: ['t6tk-mr48'],
    });
    expect(err.message).toBe(
      'a7mk-8suc on data.nj.gov has no queryable rows: SODA answered with no fields, and the Discovery catalog lists its asset type as map.',
    );
    expect(recountCalls()).toHaveLength(0);
    expect(discoveryCalls()).toHaveLength(1);
    expect(new URL(String(discoveryCalls()[0]?.[0])).searchParams.get('ids')).toBe('a7mk-8suc');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('names every parent in Discovery’s order (jwm6-8ydu)', async () => {
    route(
      () => emptyFieldsPage(2),
      () =>
        Promise.resolve(
          catalogRecord({ type: 'map', parent_fxf: ['5pue-gfbe', '59qn-t8y9'] }, 'jwm6-8ydu'),
        ),
    );

    const err = await rejectionOf(
      svc.queryDataset(
        { domain: 'data.montgomerycountymd.gov', datasetId: 'jwm6-8ydu', limit: 2 },
        createMockContext(),
      ),
    );

    expect(err.data).toMatchObject({
      reason: 'not_tabular',
      asset_type: 'map',
      parent_dataset_ids: ['5pue-gfbe', '59qn-t8y9'],
    });
  });

  it('fails an empty page with no fields the same way — the header, not the rows, is the signal', async () => {
    route(() => emptyFieldsPage(0));

    const err = await rejectionOf(svc.queryDataset(MAP, createMockContext()));

    expect(err.data).toMatchObject({ reason: 'not_tabular', parent_dataset_ids: ['t6tk-mr48'] });
    expect(recountCalls()).toHaveLength(0);
  });

  it.each([
    ['a 404', () => jsonResponse({ error: 'Not found' }, 404, 'Not Found'), undefined, 1],
    ['a 403', () => htmlResponse(403, 'Forbidden'), undefined, 1],
    [
      'a 429',
      () => jsonResponse({ message: 'slow' }, 429, 'Too Many Requests', { 'Retry-After': '0' }),
      undefined,
      1,
    ],
    [
      'a 5xx',
      () => new Response('oops', { status: 503, statusText: 'Service Unavailable' }),
      undefined,
      1,
    ],
    ['a non-JSON body', () => new Response('<html>catalog</html>', { status: 200 }), undefined, 1],
    [
      'no record for the ID',
      () => jsonResponse({ results: [], resultSetSize: 0 }, 200, 'OK'),
      undefined,
      2,
    ],
    [
      'a record with an empty parent_fxf',
      () => catalogRecord({ type: 'chart', parent_fxf: [] }),
      'chart',
      1,
    ],
    ['a record without type or parent_fxf', () => catalogRecord({}), undefined, 1],
    [
      'a record whose parent_fxf is not a list of IDs',
      () => catalogRecord({ type: 'map', parent_fxf: 't6tk-mr48' }),
      'map',
      1,
    ],
  ])(
    'still fails not_tabular, never not_found, when the lookup answers %s — no retries, no parent named',
    async (_l, discovery, assetType, expectedLookups) => {
      route(
        () => emptyFieldsPage(2),
        () => Promise.resolve(discovery()),
      );

      const err = await rejectionOf(svc.queryDataset(MAP, createMockContext()));

      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data).toEqual({
        reason: 'not_tabular',
        host: 'data.nj.gov',
        dataset_id: 'a7mk-8suc',
        ...(assetType ? { asset_type: assetType } : {}),
      });
      expect(discoveryCalls()).toHaveLength(expectedLookups);
      expect(recountCalls()).toHaveLength(0);
    },
  );

  it('still fails not_tabular when the lookup fails on the network', async () => {
    route(
      () => emptyFieldsPage(2),
      () => Promise.reject(new TypeError('fetch failed')),
    );

    const err = await rejectionOf(svc.queryDataset(MAP, createMockContext()));

    expect(err.data).toEqual({
      reason: 'not_tabular',
      host: 'data.nj.gov',
      dataset_id: 'a7mk-8suc',
    });
    expect(discoveryCalls()).toHaveLength(1);
  });

  it('abandons a hung lookup at its 2.5 s bound and fails not_tabular then', async () => {
    vi.useFakeTimers();
    route(() => emptyFieldsPage(2), hangUntilAborted);

    const { state, outcome } = track(svc.queryDataset(MAP, createMockContext()));
    await vi.advanceTimersByTimeAsync(2_499);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(state.settled).toBe(true);
    const { error } = await outcome;
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'not_tabular', host: 'data.nj.gov', dataset_id: 'a7mk-8suc' },
    });
    expect((error as McpError).data).not.toHaveProperty('parent_dataset_ids');
    expect(discoveryCalls()).toHaveLength(1);
    expect(recountCalls()).toHaveLength(0);
  });

  it('fails as cancelled, not not_tabular, when the caller aborts during the lookup', async () => {
    const controller = new AbortController();
    const cancellation = new DOMException('Caller cancelled the query', 'AbortError');
    route(
      () => emptyFieldsPage(2),
      (input, init) => {
        controller.abort(cancellation);
        return hangUntilAborted(input, init);
      },
    );

    const err = await svc
      .queryDataset(MAP, createMockContext({ signal: controller.signal }))
      .catch((e: unknown) => e);

    expect(err).toBe(cancellation);
    expect(recountCalls()).toHaveLength(0);
  });

  describe('responses that keep today’s handling (characterization)', () => {
    it('returns a count over the map’s source rows: its header names the alias', async () => {
      route(() =>
        jsonResponse([{ n: '1154' }], 200, 'OK', {
          'X-SODA2-Fields': '["n"]',
          'X-SODA2-Types': '["number"]',
        }),
      );

      const result = await svc.queryDataset(
        { domain: 'data.nj.gov', datasetId: 'a7mk-8suc', select: 'count(*) as n' },
        createMockContext(),
      );

      expect(result.rows).toEqual([{ n: '1154' }]);
      expect(discoveryCalls()).toHaveLength(0);
    });

    it('returns an all-null projection’s {} rows as data, recounted when they fill the limit', async () => {
      route(() =>
        jsonResponse([{}, {}], 200, 'OK', {
          'X-SODA2-Fields': '["location"]',
          'X-SODA2-Types': '["location"]',
        }),
      );

      const result = await svc.queryDataset(
        {
          domain: 'data.cityofchicago.org',
          datasetId: 'ijzp-q8t2',
          select: 'location',
          where: 'location IS NULL',
          limit: 2,
        },
        createMockContext(),
      );

      expect(result.rows).toEqual([{}, {}]);
      expect(result.totalCount).toBe(1154);
      expect(discoveryCalls()).toHaveLength(0);
    });

    it('returns an empty success for a zero-match where on a real table: its header lists the fields', async () => {
      route(() =>
        jsonResponse([], 200, 'OK', {
          'X-SODA2-Fields': '["id","primary_type"]',
          'X-SODA2-Types': '["number","text"]',
        }),
      );

      const result = await svc.queryDataset(
        { domain: 'data.cityofchicago.org', datasetId: 'ijzp-q8t2', where: 'id=-1', limit: 2 },
        createMockContext(),
      );

      expect(result.rows).toEqual([]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('returns {} rows as data when the response carries no X-SODA2-Fields header', async () => {
      route(() => jsonResponse([{}, {}], 200, 'OK'));

      const result = await svc.queryDataset(MAP, createMockContext());

      expect(result.rows).toEqual([{}, {}]);
      expect(result.fieldTypes).toBeUndefined();
      expect(result.totalCount).toBe(1154);
      expect(discoveryCalls()).toHaveLength(0);
    });
  });
});

describe('SocrataService.queryDataset on an asset SODA refuses row access (#74)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  /** SODA's non-tabular 403 as live for stories on data.ny.gov, data.wa.gov, and data.ct.gov (2026-11-08). */
  const refusal = () =>
    jsonResponse(
      { error: true, message: 'no row or column access to non-tabular tables' },
      403,
      'Forbidden',
    );

  /** A story's Discovery `?ids=` record, with the type and `parent_fxf` captured live. */
  const storyRecord = (id: string, domain: string, parents: string[]) =>
    jsonResponse(
      {
        results: [
          { resource: { id, name: 'X', type: 'story', parent_fxf: parents }, metadata: { domain } },
        ],
        resultSetSize: 1,
      },
      200,
      'OK',
    );

  /** Every row request answers the 403; Discovery answers with `discovery`. */
  function route(discovery: (input: unknown, init?: RequestInit) => Promise<Response>) {
    fetchSpy.mockImplementation((input, init) =>
      DISCOVERY_ORIGINS.has(originOf(input)) ? discovery(input, init) : Promise.resolve(refusal()),
    );
  }

  const sodaCalls = () => fetchSpy.mock.calls.filter((c) => !DISCOVERY_ORIGINS.has(originOf(c[0])));
  const discoveryCalls = () =>
    fetchSpy.mock.calls.filter((c) => DISCOVERY_ORIGINS.has(originOf(c[0])));

  const STORY = { domain: 'data.ny.gov', datasetId: '9hpx-asd8', limit: 2 };

  it.each([
    ['9hpx-asd8', 'data.ny.gov', ['e52k-ymww']],
    ['k356-mc56', 'data.wa.gov', ['qxh8-f4bd']],
    [
      'jixs-h7uw',
      'datahub.transportation.gov',
      ['ge9b-nbt9', '69qe-yiui', 'tnkn-dmxi', 'pm7p-zhna', 'b55b-fde7'],
    ],
  ])(
    '%s on %s names the story and its parents in catalog order, requesting the 403 once',
    async (datasetId, domain, parents) => {
      route(() => Promise.resolve(storyRecord(datasetId, domain, parents)));

      const err = await rejectionOf(
        svc.queryDataset({ domain, datasetId, limit: 2 }, createMockContext()),
      );

      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data).toEqual({
        host: domain,
        status: 403,
        reason: 'not_tabular',
        dataset_id: datasetId,
        asset_type: 'story',
        parent_dataset_ids: parents,
      });
      expect(err.message).toBe(
        `${datasetId} on ${domain} has no queryable rows: SODA refused row access, and the Discovery catalog lists its asset type as story.`,
      );
      expect(sodaCalls()).toHaveLength(1);
      expect(discoveryCalls()).toHaveLength(1);
      expect(new URL(String(discoveryCalls()[0]?.[0])).searchParams.get('ids')).toBe(datasetId);
    },
  );

  it('names the type alone for a story whose record lists no parent (q5as-kyim)', async () => {
    route(() => Promise.resolve(storyRecord('q5as-kyim', 'data.ct.gov', [])));

    const err = await rejectionOf(
      svc.queryDataset({ domain: 'data.ct.gov', datasetId: 'q5as-kyim' }, createMockContext()),
    );

    expect(err.data).toEqual({
      host: 'data.ct.gov',
      status: 403,
      reason: 'not_tabular',
      dataset_id: 'q5as-kyim',
      asset_type: 'story',
    });
    expect(err.message).toContain('lists its asset type as story');
  });

  /** The failure when the lookup adds nothing: the ID and host, the 403's status, no type or parent. */
  const unlisted = {
    host: 'data.ny.gov',
    status: 403,
    reason: 'not_tabular',
    dataset_id: '9hpx-asd8',
  };

  /** The story's catalog record as the lookup's body, on an answer whose status must still not count. */
  const storyRecordWith = (status: number, statusText: string, headers?: Record<string, string>) =>
    jsonResponse(
      {
        results: [
          {
            resource: { id: '9hpx-asd8', name: 'X', type: 'story', parent_fxf: ['e52k-ymww'] },
            metadata: { domain: 'data.ny.gov' },
          },
        ],
        resultSetSize: 1,
      },
      status,
      statusText,
      headers,
    );

  it.each([
    ['a 404', () => jsonResponse({ error: 'Not found' }, 404, 'Not Found'), 1],
    ['the same 403', refusal, 1],
    ['a gateway 403', () => htmlResponse(403, 'Forbidden'), 1],
    ['a 429', () => jsonResponse({ message: 'slow' }, 429, 'Too Many Requests'), 1],
    ['a 5xx', () => new Response('oops', { status: 503, statusText: 'Service Unavailable' }), 1],
    ['a non-JSON body', () => new Response('<html>catalog</html>', { status: 200 }), 1],
    ['no record for the ID', () => jsonResponse({ results: [], resultSetSize: 0 }, 200, 'OK'), 2],
    ['a 422 whose body is the story record', () => storyRecordWith(422, 'Unprocessable Entity'), 1],
    [
      'a 429 with Retry-After whose body is the story record',
      () => storyRecordWith(429, 'Too Many Requests', { 'Retry-After': '0' }),
      1,
    ],
    [
      'a 500 whose body is the story record',
      () => storyRecordWith(500, 'Internal Server Error'),
      1,
    ],
    ['a 502 whose body is the story record', () => storyRecordWith(502, 'Bad Gateway'), 1],
    ['a JSON null', () => jsonResponse(null, 200, 'OK'), 1],
  ])(
    'still fails not_tabular naming the ID when the lookup answers %s — one 403, bounded lookup',
    async (_label, discovery, expectedLookups) => {
      route(() => Promise.resolve(discovery()));

      const err = await rejectionOf(svc.queryDataset(STORY, createMockContext()));

      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data).toEqual(unlisted);
      expect(err.message).toBe(
        '9hpx-asd8 on data.ny.gov has no queryable rows: SODA refused row access, as it does for a story, file, link, or other non-tabular asset.',
      );
      expect(sodaCalls()).toHaveLength(1);
      expect(discoveryCalls()).toHaveLength(expectedLookups);
    },
  );

  it('still fails not_tabular when the lookup fails on the network', async () => {
    route(() => Promise.reject(new TypeError('fetch failed')));

    const err = await rejectionOf(svc.queryDataset(STORY, createMockContext()));

    expect(err.data).toEqual(unlisted);
    expect(sodaCalls()).toHaveLength(1);
  });

  it('does not wait out a Retry-After on the lookup: its 429 leaves not_tabular at once', async () => {
    vi.useFakeTimers();
    route(() =>
      Promise.resolve(storyRecordWith(429, 'Too Many Requests', { 'Retry-After': '30' })),
    );

    const { state, outcome } = track(svc.queryDataset(STORY, createMockContext()));
    await vi.advanceTimersByTimeAsync(1);

    expect(state.settled).toBe(true);
    expect(((await outcome).error as McpError).data).toEqual(unlisted);
    expect(sodaCalls()).toHaveLength(1);
    expect(discoveryCalls()).toHaveLength(1);
  });

  it('abandons a hung lookup at its 2.5 s bound and fails not_tabular then', async () => {
    vi.useFakeTimers();
    route(hangUntilAborted);

    const { state, outcome } = track(svc.queryDataset(STORY, createMockContext()));
    await vi.advanceTimersByTimeAsync(2_499);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(state.settled).toBe(true);
    const { error } = await outcome;
    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).data).toEqual(unlisted);
    expect(sodaCalls()).toHaveLength(1);
    expect(discoveryCalls()).toHaveLength(1);
  });

  it('cuts the lookup at what is left of the call deadline when that is under 2.5 s', async () => {
    vi.useFakeTimers();
    // The 403 takes 49 s, leaving the lookup 1 s.
    fetchSpy.mockImplementation((input, init) =>
      originOf(input) === DISCOVERY_ORIGIN
        ? hangUntilAborted(input, init)
        : answerAfter(49_000, refusal)(input, init),
    );

    const { state, outcome } = track(svc.queryDataset(STORY, createMockContext()));
    await vi.advanceTimersByTimeAsync(49_999);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(state.settled).toBe(true);
    expect(((await outcome).error as McpError).data).toEqual(unlisted);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('fails as cancelled, not not_tabular, when the caller aborts during the lookup', async () => {
    const controller = new AbortController();
    const cancellation = new DOMException('Caller cancelled the query', 'AbortError');
    route((input, init) => {
      controller.abort(cancellation);
      return hangUntilAborted(input, init);
    });

    const err = await svc
      .queryDataset(STORY, createMockContext({ signal: controller.signal }))
      .catch((e: unknown) => e);

    expect(err).toBe(cancellation);
    expect(sodaCalls()).toHaveLength(1);
  });
});

describe('SocrataService.listPortals portal-count cache', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  /**
   * Counts keyed by the exact Discovery `domains` param. Chicago observed live
   * (2026-07-04); Seattle's alias join observed live (2026-09-22) with
   * `only=dataset&limit=0` — `data.seattle.gov` alone answers 0. The zero count
   * sits on a domain with no alias entry, so the 0-vs-null distinction is
   * exercised without depending on the alias map.
   */
  const liveCounts: Record<string, number> = {
    'data.cityofchicago.org': 909,
    'data.seattle.gov': 0,
    'data.seattle.gov,cos-data.seattle.gov': 147,
    'data.energystar.gov': 0,
  };

  const countResponder = (input: unknown): Promise<Response> => {
    const domain = new URL(String(input)).searchParams.get('domains') ?? '';
    return Promise.resolve(
      jsonResponse(
        { results: [], resultSetSize: liveCounts[domain] ?? 42, timings: {}, warnings: [] },
        200,
        'OK',
      ),
    );
  };

  beforeEach(() => {
    resetPortalCountCache();
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    resetPortalCountCache();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('fetches one dataset-only count per domain and maps real values through', async () => {
    fetchSpy.mockImplementation(countResponder);

    const ctx = createMockContext();
    const portals = await svc.listPortals(ctx);

    expect(KNOWN_PORTAL_COUNT).toBe(61);
    expect(portals).toHaveLength(KNOWN_PORTAL_COUNT);
    expect(fetchSpy).toHaveBeenCalledTimes(KNOWN_PORTAL_COUNT);
    // Count query is scoped to dataset-type assets, count-only.
    for (const call of fetchSpy.mock.calls) {
      const url = String(call[0]);
      expect(url).toContain('only=dataset');
      expect(url).toContain('limit=0');
    }
    const chicago = portals.find((p) => p.domain === 'data.cityofchicago.org');
    expect(chicago?.datasetCount).toBe(909);
    // data.iowa.gov left Socrata: Discovery answers "Domain not found" and its
    // views endpoint is an HTML 404 — it is no longer a curated member.
    expect(portals.map((p) => p.domain)).not.toContain('data.iowa.gov');
  });

  it('states the curated portal count in the list_portals tool and portals resource descriptions', async () => {
    fetchSpy.mockImplementation(countResponder);

    const { length } = await svc.listPortals(createMockContext());

    for (const description of [listPortals.description, portalsResource.description]) {
      expect(description).toContain(`curated list of ${length} well-known portals`);
    }
  });

  it('preserves a genuine zero count on an unaliased domain — 0 is real data, not missing', async () => {
    fetchSpy.mockImplementation(countResponder);

    const ctx = createMockContext();
    const portals = await svc.listPortals(ctx);

    const energystar = portals.find((p) => p.domain === 'data.energystar.gov');
    expect(energystar?.datasetCount).toBe(0);
    expect(energystar?.datasetCount).not.toBeNull();
  });

  it('counts an aliased portal across its catalog tenants (#32)', async () => {
    fetchSpy.mockImplementation(countResponder);

    const portals = await svc.listPortals(createMockContext());

    const domainsParams = fetchSpy.mock.calls.map((c) =>
      new URL(String(c[0])).searchParams.get('domains'),
    );
    // Same alias join findDatasets applies; unaliased domains pass through unchanged.
    expect(domainsParams).toContain('data.seattle.gov,cos-data.seattle.gov');
    expect(domainsParams).not.toContain('data.seattle.gov');
    expect(domainsParams).toContain('data.cityofchicago.org');
    expect(portals.find((p) => p.domain === 'data.seattle.gov')?.datasetCount).toBe(147);
  });

  it('counts each portal in its own search_context so federated catalogs are included (#36)', async () => {
    /**
     * Live 2026-09-22 `only=dataset&limit=0` counts: without `search_context`
     * these portals answer 0 / 0 / 18 / 4; with it, 710 / 297 / 321 / 666.
     */
    const federated: Record<string, number> = {
      'data.austintexas.gov': 710,
      'data.illinois.gov': 297,
      'data.mesaaz.gov': 321,
      'data.sf.gov': 666,
    };
    fetchSpy.mockImplementation((input) => {
      const params = new URL(String(input)).searchParams;
      const domain = params.get('domains') ?? '';
      const count = params.get('search_context') === domain ? (federated[domain] ?? 42) : 0;
      return Promise.resolve(jsonResponse({ results: [], resultSetSize: count }, 200, 'OK'));
    });

    const portals = await svc.listPortals(createMockContext());

    for (const [domain, count] of Object.entries(federated)) {
      expect(portals.find((p) => p.domain === domain)?.datasetCount).toBe(count);
    }
    // Every count request is scoped to the portal's own domain as search context.
    for (const call of fetchSpy.mock.calls) {
      const params = new URL(String(call[0])).searchParams;
      expect(params.get('search_context')).toBe(params.get('domains')?.split(',')[0]);
    }
  });

  it('lists San Francisco under data.sf.gov, the host data.sfgov.org redirects to (#36)', async () => {
    fetchSpy.mockImplementation(countResponder);

    const domains = (await svc.listPortals(createMockContext())).map((p) => p.domain);

    expect(domains).toContain('data.sf.gov');
    expect(domains).not.toContain('data.sfgov.org');
  });

  it('serves the second call from cache — no additional upstream requests', async () => {
    fetchSpy.mockImplementation(countResponder);

    const ctx = createMockContext();
    await svc.listPortals(ctx);
    expect(fetchSpy).toHaveBeenCalledTimes(KNOWN_PORTAL_COUNT);

    const again = await svc.listPortals(ctx);
    expect(fetchSpy).toHaveBeenCalledTimes(KNOWN_PORTAL_COUNT);
    expect(again.find((p) => p.domain === 'data.cityofchicago.org')?.datasetCount).toBe(909);
  });

  it('degrades a failed domain to datasetCount null without failing the listing', async () => {
    fetchSpy.mockImplementation((input) => {
      const domain = new URL(String(input)).searchParams.get('domains') ?? '';
      if (domain === 'data.wa.gov') {
        // Non-SODA-shaped 404 → NotFound → non-transient, fails fast.
        return Promise.resolve(jsonResponse({ error: 'not found' }, 404, 'Not Found'));
      }
      return countResponder(input);
    });

    const ctx = createMockContext();
    const portals = await svc.listPortals(ctx);

    expect(portals).toHaveLength(KNOWN_PORTAL_COUNT);
    expect(portals.find((p) => p.domain === 'data.wa.gov')?.datasetCount).toBeNull();
    expect(portals.find((p) => p.domain === 'data.cityofchicago.org')?.datasetCount).toBe(909);
  });

  it('fails a cancelled refresh as cancelled and leaves the counts to the next call (#59)', async () => {
    const controller = new AbortController();
    const cancellation = new DOMException('Caller cancelled the listing', 'AbortError');
    fetchSpy.mockImplementation((input, init) => {
      controller.abort(cancellation);
      return hangUntilAborted(input, init);
    });

    await expect(svc.listPortals(createMockContext({ signal: controller.signal }))).rejects.toBe(
      cancellation,
    );

    // The cancelled refresh did not mark the cache fresh: the next call counts every portal.
    fetchSpy.mockReset();
    fetchSpy.mockImplementation(countResponder);
    const portals = await svc.listPortals(createMockContext());
    expect(fetchSpy).toHaveBeenCalledTimes(KNOWN_PORTAL_COUNT);
    expect(portals.find((p) => p.domain === 'data.cityofchicago.org')?.datasetCount).toBe(909);
  });

  it('serves the counts it has to a call waiting on another call whose refresh was cancelled (#59)', async () => {
    const controller = new AbortController();
    const cancellation = new DOMException('Caller cancelled the listing', 'AbortError');
    fetchSpy.mockImplementation(hangUntilAborted);

    const first = svc.listPortals(createMockContext({ signal: controller.signal }));
    const second = svc.listPortals(createMockContext());
    controller.abort(cancellation);

    await expect(first).rejects.toBe(cancellation);
    const portals = await second;
    expect(portals).toHaveLength(KNOWN_PORTAL_COUNT);
    expect(portals.every((p) => p.datasetCount === null)).toBe(true);
    // One refresh for both calls: only its first chunk of 8 was asked before the abort.
    expect(fetchSpy).toHaveBeenCalledTimes(8);
  });

  it('rejects a waiting caller immediately when its own signal aborts while the leading refresh finishes (#59, #91)', async () => {
    let releaseFirstChunk: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFirstChunk = resolve;
    });
    fetchSpy.mockImplementation(async (input) => {
      await gate;
      return countResponder(input);
    });

    const first = svc.listPortals(createMockContext());
    const waitingController = new AbortController();
    const cancellation = new DOMException('Second caller aborted', 'AbortError');
    const second = svc.listPortals(createMockContext({ signal: waitingController.signal }));

    waitingController.abort(cancellation);
    await expect(second).rejects.toBe(cancellation);

    // Leading caller finishes uninterrupted and populates all 61 counts.
    releaseFirstChunk?.();
    const portals = await first;
    expect(portals).toHaveLength(KNOWN_PORTAL_COUNT);
    expect(portals.find((p) => p.domain === 'data.cityofchicago.org')?.datasetCount).toBe(909);
  });

  it('rejects an already-aborted caller immediately when joining an in-flight refresh (#59, #91)', async () => {
    fetchSpy.mockImplementation(hangUntilAborted);
    const leadingController = new AbortController();
    const first = svc.listPortals(createMockContext({ signal: leadingController.signal }));

    const alreadyAborted = new AbortController();
    const cancellation = new DOMException('Already cancelled', 'AbortError');
    alreadyAborted.abort(cancellation);

    await expect(
      svc.listPortals(createMockContext({ signal: alreadyAborted.signal })),
    ).rejects.toBe(cancellation);

    leadingController.abort(new DOMException('Cleanup', 'AbortError'));
    await expect(first).rejects.toThrow();
  });

  // Characterization tests for existing #31 cache invariants before #90/#91 edits.
  it('retains stale cached counts when a post-TTL refresh fails for some or all portals (#31, #91)', async () => {
    vi.useFakeTimers();
    try {
      fetchSpy.mockImplementation(countResponder);
      const initial = await svc.listPortals(createMockContext());
      expect(initial.find((p) => p.domain === 'data.cityofchicago.org')?.datasetCount).toBe(909);
      expect(initial.find((p) => p.domain === 'data.wa.gov')?.datasetCount).toBe(42);

      // Advance past the 24-hour TTL so the next call triggers a refresh.
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000 + 1);
      fetchSpy.mockReset();
      fetchSpy.mockImplementation((input) => {
        const domain = new URL(String(input)).searchParams.get('domains') ?? '';
        if (domain === 'data.cityofchicago.org') {
          return Promise.resolve(jsonResponse({ error: 'Not found' }, 404, 'Not Found'));
        }
        if (domain === 'data.wa.gov') {
          return Promise.resolve(jsonResponse({ results: [], resultSetSize: 1085 }, 200, 'OK'));
        }
        return Promise.resolve(jsonResponse({ results: [], resultSetSize: 55 }, 200, 'OK'));
      });

      const refreshed = await svc.listPortals(createMockContext());
      // Failed domain retains its stale cached value (909); succeeded domains update.
      expect(refreshed.find((p) => p.domain === 'data.cityofchicago.org')?.datasetCount).toBe(909);
      expect(refreshed.find((p) => p.domain === 'data.wa.gov')?.datasetCount).toBe(1085);
    } finally {
      vi.useRealTimers();
    }
  });

  it('schedules a 5-minute retry window after an all-failed cold refresh instead of the 24-hour TTL (#31, #91)', async () => {
    vi.useFakeTimers();
    try {
      // Every portal fails fast with a non-transient 404 → fetched === 0.
      fetchSpy.mockImplementation(() =>
        Promise.resolve(jsonResponse({ error: 'Not found' }, 404, 'Not Found')),
      );
      const failed = await svc.listPortals(createMockContext());
      expect(failed.every((p) => p.datasetCount === null)).toBe(true);
      const firstPassCalls = fetchSpy.mock.calls.length;

      // Before 5 minutes: served from cache without hitting upstream again.
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 - 1);
      await svc.listPortals(createMockContext());
      expect(fetchSpy).toHaveBeenCalledTimes(firstPassCalls);

      // At 5 minutes: retries immediately instead of waiting 24 hours.
      fetchSpy.mockReset();
      fetchSpy.mockImplementation(countResponder);
      await vi.advanceTimersByTimeAsync(1);
      const recovered = await svc.listPortals(createMockContext());
      expect(fetchSpy).toHaveBeenCalledTimes(firstPassCalls);
      expect(recovered.find((p) => p.domain === 'data.cityofchicago.org')?.datasetCount).toBe(909);
    } finally {
      vi.useRealTimers();
    }
  });

  // Reproducing tests for #90 and #91 curated catalog expansion and EU count routing.
  it('lists 61 curated portals without data.michigan.gov, with all 15 US and 8 EU additions (#90, #91)', async () => {
    const liveSampleCounts: Record<string, number> = {
      'www.datos.gov.co': 8503,
      'opendata.rdw.nl': 75,
      'www.dati.lombardia.it': 3466,
      'data.cityofnewyork.us': 2427,
    };
    fetchSpy.mockImplementation((input) => {
      const domain = new URL(String(input)).searchParams.get('domains') ?? '';
      return Promise.resolve(
        jsonResponse({ results: [], resultSetSize: liveSampleCounts[domain] ?? 42 }, 200, 'OK'),
      );
    });

    const portals = await svc.listPortals(createMockContext());
    const byDomain = new Map(portals.map((p) => [p.domain, p]));

    expect(portals).toHaveLength(61);
    expect(fetchSpy).toHaveBeenCalledTimes(61);
    // Removed / excluded dead or broken portals.
    expect(byDomain.has('data.michigan.gov')).toBe(false);
    expect(byDomain.has('www.datahub.va.gov')).toBe(false);
    expect(byDomain.has('opendata.l-h.cat')).toBe(false);
    // All 15 #91 US-catalog additions with canonical organization names.
    const expectedUsAdditions: ReadonlyArray<[string, string]> = [
      ['www.datos.gov.co', 'Government of Colombia (Datos Abiertos)'],
      ['gnb.socrata.com', 'Government of New Brunswick'],
      ['data.bayareametro.gov', 'Metropolitan Transportation Commission (Bay Area Metro)'],
      ['health.data.ny.gov', 'New York State Department of Health'],
      ['open.piercecountywa.gov', 'Pierce County, WA'],
      ['healthdata.tn.gov', 'State of Tennessee Department of Health'],
      ['data.novascotia.ca', 'Province of Nova Scotia'],
      ['data.winnipeg.ca', 'City of Winnipeg'],
      ['data.bloomington.in.gov', 'City of Bloomington, IN'],
      ['data.transportation.gov', 'U.S. Department of Transportation'],
      ['data.bts.gov', 'Bureau of Transportation Statistics'],
      ['data.ramseycountymn.gov', 'Ramsey County, MN'],
      ['data.buffalony.gov', 'City of Buffalo, NY'],
      ['www.data.act.gov.au', 'Australian Capital Territory'],
      ['data.everettwa.gov', 'City of Everett, WA'],
    ];
    for (const [domain, organization] of expectedUsAdditions) {
      expect(byDomain.get(domain)).toMatchObject({ domain, organization });
    }
    // All 8 #90 EU-catalog additions with canonical organization names.
    const expectedEuAdditions: ReadonlyArray<[string, string]> = [
      ['www.dati.lombardia.it', 'Regione Lombardia'],
      ['hub.dati.lombardia.it', 'Regione Lombardia (Open Data Hub)'],
      ['analisi.transparenciacatalunya.cat', 'Generalitat de Catalunya'],
      ['www.dati.friuliveneziagiulia.it', 'Regione Autonoma Friuli Venezia Giulia'],
      ['cohesiondata.ec.europa.eu', 'European Commission (Cohesion Open Data)'],
      ['opendata.camden.gov.uk', 'London Borough of Camden'],
      ['opendata.rdw.nl', 'RDW (Netherlands Vehicle Authority)'],
      ['data.cdp.net', 'CDP (Carbon Disclosure Project)'],
    ];
    for (const [domain, organization] of expectedEuAdditions) {
      expect(byDomain.get(domain)).toMatchObject({ domain, organization });
    }
    // Public PortalEntry never exposes internal catalog routing metadata.
    for (const portal of portals) {
      expect('catalog' in portal).toBe(false);
    }
    expect(byDomain.get('www.datos.gov.co')?.datasetCount).toBe(8503);
    expect(byDomain.get('opendata.rdw.nl')?.datasetCount).toBe(75);
    expect(byDomain.get('www.dati.lombardia.it')?.datasetCount).toBe(3466);
  });

  it('fetches EU portal counts directly from api.eu.socrata.com without hitting US first (#90)', async () => {
    const euDomains = new Set([
      'www.dati.lombardia.it',
      'hub.dati.lombardia.it',
      'analisi.transparenciacatalunya.cat',
      'www.dati.friuliveneziagiulia.it',
      'cohesiondata.ec.europa.eu',
      'opendata.camden.gov.uk',
      'opendata.rdw.nl',
      'data.cdp.net',
    ]);
    fetchSpy.mockImplementation((input) => {
      const url = new URL(String(input));
      const domain = url.searchParams.get('domains') ?? '';
      if (euDomains.has(domain) && url.origin !== EU_DISCOVERY_ORIGIN) {
        return Promise.resolve(
          jsonResponse({ error: `Domain not found: ${domain}` }, 404, 'Not Found'),
        );
      }
      return Promise.resolve(jsonResponse({ results: [], resultSetSize: 75 }, 200, 'OK'));
    });

    const portals = await svc.listPortals(createMockContext());

    const usCalls = fetchSpy.mock.calls.filter((c) => originOf(c[0]) === DISCOVERY_ORIGIN);
    const euCalls = fetchSpy.mock.calls.filter((c) => originOf(c[0]) === EU_DISCOVERY_ORIGIN);
    expect(usCalls).toHaveLength(53);
    expect(euCalls).toHaveLength(8);
    expect(new Set(euCalls.map((c) => new URL(String(c[0])).searchParams.get('domains')))).toEqual(
      euDomains,
    );
    for (const domain of euDomains) {
      expect(portals.find((p) => p.domain === domain)?.datasetCount).toBe(75);
    }
  });
});

describe('SocrataService.getDataset views metadata', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('preserves each attachment and prefers asset IDs over legacy blobs', async () => {
    fetchSpy.mockResolvedValueOnce(
      Response.json({
        id: 'aaaa-1111',
        metadata: {
          attachments: [
            null,
            { assetId: '  abc/1  ', blobId: 'old', name: ' A ', filename: 'unused' },
            { assetId: ' ', blobId: ' x?y ', name: ' ', filename: 'C:\\path\\B' },
            { assetId: 'abc/1', name: 42 },
            { assetId: 123, blobId: 'legacy' },
            { assetId: 'invalid\ud800' },
            { assetId: '..' },
          ],
        },
      }),
    );
    const result = await svc.getDataset('data.nj.gov', 'bbbb-2222', createMockContext());
    expect(result.attachments).toEqual([
      { url: 'https://data.nj.gov/api/views/aaaa-1111/files/abc%2F1', name: ' A ' },
      { url: 'https://data.nj.gov/api/assets/x%3Fy', name: 'C:\\path\\B' },
      { url: 'https://data.nj.gov/api/views/aaaa-1111/files/abc%2F1' },
      { url: 'https://data.nj.gov/api/assets/legacy' },
    ]);
    expect(result).not.toHaveProperty('file');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    { attachments: null },
    { attachments: [] },
    { attachments: { assetId: 'x' } },
    { attachments: [null, false, [], {}, { assetId: ' ', blobId: 42 }] },
  ])('omits unusable attachments in %j', async (metadata) => {
    fetchSpy.mockResolvedValueOnce(Response.json({ id: 'aaaa-1111', metadata }));
    const meta = await svc.getDataset('data.nj.gov', 'aaaa-1111', createMockContext());
    expect(meta).not.toHaveProperty('attachments');
  });

  it.each([
    [' Restaurant Citations ', undefined, { fieldName: 'name' }, 'Restaurant Citations', undefined],
    [' rOw ', 17, { id: 17, fieldName: 'job_s1_no' }, undefined, 'job_s1_no'],
    [
      'Traffic Crash',
      17,
      { id: 17, fieldName: 'crash_record_id' },
      'Traffic Crash',
      'crash_record_id',
    ],
    ['', 17, { id: 18, fieldName: 'other' }, undefined, undefined],
    [false, 17, { id: 17, name: 'Label' }, undefined, undefined],
    [null, 17, { id: 17, fieldName: ' ', dataTypeName: 'point' }, undefined, undefined],
    [' ', 17, { id: 17, fieldName: ':@computed_region_id' }, undefined, undefined],
    ['Row', null, { id: null, fieldName: 'id' }, undefined, undefined],
    ['Row', false, { id: false, fieldName: 'id' }, undefined, undefined],
  ] as const)(
    'resolves label %j and column ID %j against %j',
    async (rowLabel, rowIdentifierColumnId, column, label, key) => {
      fetchSpy.mockResolvedValueOnce(
        Response.json({
          id: 'aaaa-1111',
          metadata: { rowLabel },
          rowIdentifierColumnId,
          columns: [column],
        }),
      );
      const meta = await svc.getDataset('data.nj.gov', 'aaaa-1111', createMockContext());
      if (label) expect(meta.rowLabel).toBe(label);
      else expect(meta).not.toHaveProperty('rowLabel');
      if (key) expect(meta.rowIdentifier).toBe(key);
      else expect(meta).not.toHaveProperty('rowIdentifier');
    },
  );

  it('skips malformed column entries without losing a later declared key or counts', async () => {
    fetchSpy.mockResolvedValueOnce(
      Response.json({
        id: 'aaaa-1111',
        rowIdentifierColumnId: 17,
        columns: [null, 42, { id: 17, fieldName: 'id', cachedContents: { count: 22 } }],
      }),
    );
    const meta = await svc.getDataset('data.nj.gov', 'aaaa-1111', createMockContext());
    expect(meta).toMatchObject({
      rowIdentifier: 'id',
      rowCount: 22,
      columns: [{ fieldName: 'id' }],
    });
  });

  it('keeps exact portal labels while skipping malformed groups and fields', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse(
        {
          id: 'd6yy-54nr',
          attribution: ' NY ',
          attributionLink: 'http://nylottery.ny.gov',
          metadata: {
            custom_fields: {
              'Additional Resources': {
                'See Also': 'A',
                'See Also ': ' B ',
                number: 4,
                blank: ' ',
                list: ['a'],
              },
              ['__proto__']: { constructor: 'saved' },
              Empty: {},
              broken: false,
              array: ['a'],
              missing: null,
            },
          },
        },
        200,
        'OK',
      ),
    );
    const meta = await svc.getDataset('data.ny.gov', 'd6yy-54nr', createMockContext());
    expect(meta.attribution).toBe(' NY ');
    expect(meta.attributionLink).toBe('http://nylottery.ny.gov');
    expect(meta.customMetadata).toEqual({
      'Additional Resources': { 'See Also': 'A', 'See Also ': ' B ' },
      ['__proto__']: { constructor: 'saved' },
    });
  });

  it('omits empty publisher fields and cached values, retaining the column type and non-null count', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse(
        {
          id: 'ijzp-q8t2',
          attribution: '  ',
          attributionLink: null,
          metadata: { custom_fields: { Empty: { label: ' ', nested: {}, value: null }, list: [] } },
          columns: [
            {
              fieldName: 'date',
              dataTypeName: 'calendar_date',
              cachedContents: { non_null: '3', top: [{ item: 'old' }] },
            },
          ],
        },
        200,
        'OK',
      ),
    );
    expect(
      await svc.getDataset('data.cityofchicago.org', 'ijzp-q8t2', createMockContext()),
    ).toEqual({
      datasetId: 'ijzp-q8t2',
      domain: 'data.cityofchicago.org',
      url: 'https://data.cityofchicago.org/d/ijzp-q8t2',
      name: '',
      tags: [],
      columns: [{ fieldName: 'date', dataType: 'calendar_date', nonNullCount: 3 }],
    });
  });

  it('derives row_count from column cachedContents when the top-level key is absent (live Chicago shape)', async () => {
    // Real views-API shape from data.cityofchicago.org/ijzp-q8t2 (2026-07-04):
    // no top-level cachedContents; column-level count/non_null are numeric strings.
    fetchSpy.mockResolvedValue(
      jsonResponse(
        {
          id: 'ijzp-q8t2',
          name: 'Crimes - 2001 to Present',
          columns: [
            {
              fieldName: 'id',
              dataTypeName: 'number',
              cachedContents: { count: '8585919', non_null: '8585919', null: '0' },
            },
            {
              fieldName: 'case_number',
              dataTypeName: 'text',
              cachedContents: { count: '8585919', non_null: '8585915', null: '4' },
            },
          ],
        },
        200,
        'OK',
      ),
    );

    const ctx = createMockContext();
    const meta = await svc.getDataset('data.cityofchicago.org', 'ijzp-q8t2', ctx);

    expect(meta.rowCount).toBe(8585919);
    expect(meta.rowCountSource).toBe('column_cached_contents');
  });

  it('derives from count, not non_null — count = non_null + null (live Seattle shape)', async () => {
    // data.seattle.gov/kzjm-xkqj address column (2026-07-04):
    // count 2182753 = non_null 2182743 + null 10.
    fetchSpy.mockResolvedValue(
      jsonResponse(
        {
          id: 'kzjm-xkqj',
          name: 'Seattle Real Time Fire 911 Calls',
          columns: [
            {
              fieldName: 'address',
              dataTypeName: 'text',
              cachedContents: { count: '2182753', non_null: '2182743', null: '10' },
            },
          ],
        },
        200,
        'OK',
      ),
    );

    const ctx = createMockContext();
    const meta = await svc.getDataset('data.seattle.gov', 'kzjm-xkqj', ctx);

    expect(meta.rowCount).toBe(2182753);
    expect(meta.rowCountSource).toBe('column_cached_contents');
    expect(meta.columns[0]?.nonNullCount).toBe(2182743);
  });

  it('prefers the top-level cachedContents count and marks the source accordingly', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse(
        {
          id: 'aaaa-1111',
          name: 'Direct Count Dataset',
          cachedContents: { total_rows: '150000' },
          columns: [
            {
              fieldName: 'id',
              dataTypeName: 'number',
              cachedContents: { count: '149000', non_null: '149000' },
            },
          ],
        },
        200,
        'OK',
      ),
    );

    const ctx = createMockContext();
    const meta = await svc.getDataset('data.example.gov', 'aaaa-1111', ctx);

    expect(meta.rowCount).toBe(150000);
    expect(meta.rowCountSource).toBe('top_level_cached_contents');
  });

  it('falls through to column derivation when top-level cachedContents exists but has no count fields', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse(
        {
          id: 'bbbb-2222',
          name: 'Empty Top-Level Cache',
          cachedContents: {},
          columns: [
            {
              fieldName: 'id',
              dataTypeName: 'number',
              cachedContents: { count: '777', non_null: '777' },
            },
          ],
        },
        200,
        'OK',
      ),
    );

    const ctx = createMockContext();
    const meta = await svc.getDataset('data.example.gov', 'bbbb-2222', ctx);

    expect(meta.rowCount).toBe(777);
    expect(meta.rowCountSource).toBe('column_cached_contents');
  });

  it('omits row_count and row_count_source when no usable count exists anywhere', async () => {
    // Garbage shapes must never coerce to a fabricated number: 'n/a' → NaN,
    // whitespace-only and non-string/number values would Number()-coerce to 0.
    fetchSpy.mockResolvedValue(
      jsonResponse(
        {
          id: 'cccc-3333',
          name: 'No Counts Anywhere',
          columns: [
            {
              fieldName: 'id',
              dataTypeName: 'number',
              cachedContents: { count: 'n/a', non_null: 'n/a' },
            },
            { fieldName: 'pad', dataTypeName: 'text', cachedContents: { count: '   ' } },
            { fieldName: 'odd', dataTypeName: 'text', cachedContents: { count: [] } },
            { fieldName: 'note', dataTypeName: 'text' },
          ],
        },
        200,
        'OK',
      ),
    );

    const ctx = createMockContext();
    const meta = await svc.getDataset('data.example.gov', 'cccc-3333', ctx);

    expect(meta.rowCount).toBeUndefined();
    expect(meta.rowCountSource).toBeUndefined();
    // Unparseable non_null is omitted rather than becoming a NaN count.
    expect(meta.columns[0]?.nonNullCount).toBeUndefined();
  });

  it('omits viewQuery, file, and externalUrls on a plain tabular views record (characterization)', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse(
        {
          id: '43nn-pn8j',
          name: 'DOHMH New York City Restaurant Inspection Results',
          assetType: 'dataset',
          viewType: 'tabular',
          columns: [{ fieldName: 'camis', dataTypeName: 'text' }],
        },
        200,
        'OK',
      ),
    );

    const meta = await svc.getDataset('data.cityofnewyork.us', '43nn-pn8j', createMockContext());

    expect(meta).not.toHaveProperty('viewQuery');
    expect(meta).not.toHaveProperty('file');
    expect(meta).not.toHaveProperty('externalUrls');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  describe('viewQuery from /api/views/<id>.json queryString (#88)', () => {
    const CHICAGO_QUERY =
      'SELECT `name`, `job_titles`, `department`, `full_or_part_time`, `salary_or_hourly`, `typical_hours` AS `frequency_description`, `annual_salary`, `hourly_rate` WHERE upper(`full_or_part_time`) = "F" ORDER BY `name` ASC NULL LAST';
    const WA_QUERY =
      'SELECT `openedyear`, `business`, count(`id`) AS `id` GROUP BY `business`,`openedyear` ORDER BY `id` DESC NULL LAST';
    const SF_MULTILINE_QUERY = [
      'SELECT',
      ...Array.from({ length: 49 }, (_, i) => `  \`col_${i + 1}\`${i < 48 ? ',' : ''}`),
      'WHERE `primary_address_flag` IN ("Y")',
    ].join('\n');

    it.each([
      [
        'single-line filtered view (n4bx-5kf6)',
        'data.cityofchicago.org',
        'n4bx-5kf6',
        'filter',
        CHICAGO_QUERY,
      ],
      ['aggregated filtered view (k5r7-nvip)', 'data.wa.gov', 'k5r7-nvip', 'filter', WA_QUERY],
      [
        '51-line multiline filtered view (f2jc-ivnc)',
        'data.sf.gov',
        'f2jc-ivnc',
        'filter',
        SF_MULTILINE_QUERY,
      ],
      [
        'non-filter asset carrying queryString',
        'data.example.gov',
        'abcd-1234',
        'dataset',
        'SELECT `a` WHERE `b` = 1',
      ],
      [
        'view with omitted assetType carrying queryString',
        'data.example.gov',
        'abcd-5678',
        undefined,
        '  SELECT `a`  ',
      ],
    ])(
      'copies queryString verbatim onto viewQuery for %s in one request',
      async (_label, domain, id, assetType, queryString) => {
        fetchSpy.mockResolvedValue(
          jsonResponse(
            {
              id,
              name: 'View',
              ...(assetType ? { assetType } : {}),
              queryString,
              columns: [],
            },
            200,
            'OK',
          ),
        );

        const meta = await svc.getDataset(domain, id, createMockContext());

        expect(meta.viewQuery).toBe(queryString);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      },
    );

    it.each([
      ['absent queryString on a filter (i98e-djp9)', { assetType: 'filter' }],
      ['absent queryString on a dataset (43nn-pn8j)', { assetType: 'dataset' }],
      ['empty queryString', { assetType: 'filter', queryString: '' }],
      ['whitespace-only queryString', { assetType: 'filter', queryString: '  \n\t  ' }],
      ['null queryString', { assetType: 'filter', queryString: null }],
      ['non-string queryString', { assetType: 'filter', queryString: { select: '*' } }],
    ])('omits viewQuery for %s', async (_label, extra) => {
      fetchSpy.mockResolvedValue(
        jsonResponse({ id: 'i98e-djp9', name: 'View', columns: [], ...extra }, 200, 'OK'),
      );

      const meta = await svc.getDataset('data.sf.gov', 'i98e-djp9', createMockContext());

      expect(meta).not.toHaveProperty('viewQuery');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('url, file, and externalUrls from /api/views/<id>.json (#89)', () => {
    it('builds url from normalized domain and canonical ID, including on aliases (5it6-gc2r -> t6tk-mr48)', async () => {
      fetchSpy.mockResolvedValue(
        jsonResponse(
          {
            id: 't6tk-mr48',
            name: 'Vehicle Inspection Facility Locations',
            assetType: 'dataset',
            viewType: 'tabular',
            columns: [],
          },
          200,
          'OK',
        ),
      );

      const meta = await svc.getDataset('https://DATA.NJ.GOV/', '5it6-gc2r', createMockContext());

      expect(meta.datasetId).toBe('5it6-gc2r');
      expect(meta.canonicalDatasetId).toBe('t6tk-mr48');
      expect(meta.url).toBe('https://data.nj.gov/d/t6tk-mr48');
      expect(meta).not.toHaveProperty('file');
      expect(meta).not.toHaveProperty('externalUrls');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('builds file download metadata on a hosted file asset (7ruf-yihe) in one request', async () => {
      fetchSpy.mockResolvedValue(
        jsonResponse(
          {
            id: '7ruf-yihe',
            name: 'NYS Open Data Program Overview',
            assetType: 'file',
            viewType: 'blobby',
            blobId: '7bc69e70-7f8f-42be-9ef5-c01d3c2a56c8',
            blobFilename: 'OpenDataProgramOverview v2.0 April 2026.pdf',
            blobMimeType: 'application/pdf',
            blobFileSize: 229223,
            columns: [],
          },
          200,
          'OK',
        ),
      );

      const meta = await svc.getDataset('data.ny.gov', '7ruf-yihe', createMockContext());

      expect(meta.url).toBe('https://data.ny.gov/d/7ruf-yihe');
      expect(meta.file).toEqual({
        url: 'https://data.ny.gov/api/views/7ruf-yihe/files/7bc69e70-7f8f-42be-9ef5-c01d3c2a56c8',
        name: 'OpenDataProgramOverview v2.0 April 2026.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 229223,
      });
      expect(meta).not.toHaveProperty('externalUrls');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('uses canonical ID and URI-encodes blobId in file.url, preserves zero size, and omits invalid file metadata', async () => {
      fetchSpy.mockResolvedValue(
        jsonResponse(
          {
            id: 't6tk-mr48',
            name: 'Alias File',
            assetType: 'file',
            blobId: '../bad/id?x=1#frag',
            blobFilename: '   ',
            blobMimeType: null,
            blobFileSize: 0,
            columns: [],
          },
          200,
          'OK',
        ),
      );

      const meta = await svc.getDataset('data.nj.gov', '5it6-gc2r', createMockContext());

      expect(meta.file).toEqual({
        url: 'https://data.nj.gov/api/views/t6tk-mr48/files/..%2Fbad%2Fid%3Fx%3D1%23frag',
        sizeBytes: 0,
      });

      fetchSpy.mockResolvedValueOnce(
        jsonResponse(
          {
            id: 'aaaa-1111',
            name: 'Negative size file',
            assetType: 'file',
            blobId: 'abc-123',
            blobFileSize: -5,
            columns: [],
          },
          200,
          'OK',
        ),
      );
      const negMeta = await svc.getDataset('data.ny.gov', 'aaaa-1111', createMockContext());
      expect(negMeta.file).toEqual({
        url: 'https://data.ny.gov/api/views/aaaa-1111/files/abc-123',
      });

      fetchSpy.mockResolvedValueOnce(
        jsonResponse(
          { id: 'bbbb-2222', name: 'Blank blob', assetType: 'file', blobId: '  ', columns: [] },
          200,
          'OK',
        ),
      );
      const blankMeta = await svc.getDataset('data.ny.gov', 'bbbb-2222', createMockContext());
      expect(blankMeta).not.toHaveProperty('file');
    });

    it('collects and deduplicates externalUrls from accessPoints and additionalAccessPoints on link assets (c5dk-m6ea, w3qt-9btr)', async () => {
      fetchSpy.mockResolvedValueOnce(
        jsonResponse(
          {
            id: 'c5dk-m6ea',
            name: 'Citywide Crime Statistics',
            assetType: 'href',
            viewType: 'href',
            metadata: {
              accessPoints: {
                shtml:
                  'http://www1.nyc.gov/site/nypd/stats/crime-statistics/citywide-crime-stats.page',
              },
              additionalAccessPoints: [
                {
                  urls: {
                    shtml:
                      'http://www1.nyc.gov/site/nypd/stats/crime-statistics/citywide-crime-stats.page',
                  },
                },
              ],
            },
            columns: [],
          },
          200,
          'OK',
        ),
      );

      const nyc = await svc.getDataset('data.cityofnewyork.us', 'c5dk-m6ea', createMockContext());
      expect(nyc.url).toBe('https://data.cityofnewyork.us/d/c5dk-m6ea');
      expect(nyc.externalUrls).toEqual([
        'http://www1.nyc.gov/site/nypd/stats/crime-statistics/citywide-crime-stats.page',
      ]);

      fetchSpy.mockResolvedValueOnce(
        jsonResponse(
          {
            id: 'w3qt-9btr',
            name: 'Neighborhood Map Atlas Neighborhoods',
            assetType: 'federated_href',
            viewType: 'href',
            metadata: {
              accessPoints: {
                'text/html':
                  'https://data-seattlecitygis.opendata.arcgis.com/datasets/b4a142f592e94d39a3bf787f3c112c1d_0',
              },
              additionalAccessPoints: [
                {
                  urls: {
                    'text/html':
                      'https://data-seattlecitygis.opendata.arcgis.com/datasets/b4a142f592e94d39a3bf787f3c112c1d_0',
                  },
                  title: 'ArcGIS Hub Dataset',
                },
                {
                  urls: {
                    'application/json':
                      'https://services.arcgis.com/ZOyb2t4B0UYuYNYH/arcgis/rest/services/nma_nhoods_sub/FeatureServer',
                  },
                  title: 'ArcGIS GeoService',
                },
                {
                  urls: {
                    'text/csv':
                      'https://data-seattlecitygis.opendata.arcgis.com/api/download/v1/items/b4a142f592e94d39a3bf787f3c112c1d/csv?layers=0',
                  },
                  title: 'CSV',
                },
                {
                  urls: {
                    'application/zip':
                      'https://data-seattlecitygis.opendata.arcgis.com/api/download/v1/items/b4a142f592e94d39a3bf787f3c112c1d/shapefile?layers=0',
                  },
                  title: 'Shapefile',
                },
                {
                  urls: {
                    'application/vnd.geo+json':
                      'https://data-seattlecitygis.opendata.arcgis.com/api/download/v1/items/b4a142f592e94d39a3bf787f3c112c1d/geojson?layers=0',
                  },
                  title: 'GeoJSON',
                },
                {
                  urls: {
                    'application/vnd.google-earth.kml+xml':
                      'https://data-seattlecitygis.opendata.arcgis.com/api/download/v1/items/b4a142f592e94d39a3bf787f3c112c1d/kml?layers=0',
                  },
                  title: 'KML',
                },
              ],
            },
            columns: [],
          },
          200,
          'OK',
        ),
      );

      const seattle = await svc.getDataset(
        'cos-data.seattle.gov',
        'w3qt-9btr',
        createMockContext(),
      );
      expect(seattle.externalUrls).toEqual([
        'https://data-seattlecitygis.opendata.arcgis.com/datasets/b4a142f592e94d39a3bf787f3c112c1d_0',
        'https://services.arcgis.com/ZOyb2t4B0UYuYNYH/arcgis/rest/services/nma_nhoods_sub/FeatureServer',
        'https://data-seattlecitygis.opendata.arcgis.com/api/download/v1/items/b4a142f592e94d39a3bf787f3c112c1d/csv?layers=0',
        'https://data-seattlecitygis.opendata.arcgis.com/api/download/v1/items/b4a142f592e94d39a3bf787f3c112c1d/shapefile?layers=0',
        'https://data-seattlecitygis.opendata.arcgis.com/api/download/v1/items/b4a142f592e94d39a3bf787f3c112c1d/geojson?layers=0',
        'https://data-seattlecitygis.opendata.arcgis.com/api/download/v1/items/b4a142f592e94d39a3bf787f3c112c1d/kml?layers=0',
      ]);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('filters invalid, credentialed, and newline URLs, tolerates malformed nested entries and prototype keys, and skips non-link assets', async () => {
      fetchSpy.mockResolvedValueOnce(
        jsonResponse(
          {
            id: 'aaaa-1111',
            name: 'Link via viewType only',
            viewType: 'href',
            metadata: {
              accessPoints: {
                badJs: 'javascript:alert(1)',
                badData: 'data:text/html,hi',
                badFile: 'file:///etc/passwd',
                badRel: '/relative/path',
                badProtoRel: '//example.com/a',
                badNoSlashes: 'https:example.com/a',
                badUserPass: 'https://user:pass@example.com/x',
                badUser: 'https://user@example.com/x',
                badEmptyCred: 'https://:@example.com/x',
                badLf: 'https://example.com/\nfoo',
                badCrLf: 'https://example.com/\r\nfoo',
                badTab: 'https://example.com/a\tb',
                badNum: 42,
                ['__proto__']: 'https://proto.example/a',
                constructor: 'https://ctor.example/b',
              },
              additionalAccessPoints: [
                null,
                'not-an-object',
                { urls: ['not-a-record'] },
                {
                  urls: {
                    ok: 'https://example.com/path (1)/[a]/<x>?q=1',
                    dup: 'https://proto.example/a',
                  },
                },
              ],
            },
            columns: [],
          },
          200,
          'OK',
        ),
      );

      const link = await svc.getDataset('data.example.gov', 'aaaa-1111', createMockContext());
      expect(link.externalUrls).toEqual([
        'https://proto.example/a',
        'https://ctor.example/b',
        'https://example.com/path (1)/[a]/<x>?q=1',
      ]);

      // Empty surviving URLs omit externalUrls completely.
      fetchSpy.mockResolvedValueOnce(
        jsonResponse(
          {
            id: 'bbbb-2222',
            name: 'All invalid links',
            assetType: 'href',
            metadata: { accessPoints: { bad: 'javascript:alert(1)' } },
            columns: [],
          },
          200,
          'OK',
        ),
      );
      const emptyLink = await svc.getDataset('data.example.gov', 'bbbb-2222', createMockContext());
      expect(emptyLink).not.toHaveProperty('externalUrls');

      // Non-link asset ignores metadata.accessPoints.
      fetchSpy.mockResolvedValueOnce(
        jsonResponse(
          {
            id: 'cccc-3333',
            name: 'Tabular asset',
            assetType: 'dataset',
            viewType: 'tabular',
            metadata: { accessPoints: { html: 'https://example.com/should-not-emit' } },
            columns: [],
          },
          200,
          'OK',
        ),
      );
      const tabular = await svc.getDataset('data.example.gov', 'cccc-3333', createMockContext());
      expect(tabular).not.toHaveProperty('externalUrls');
    });
  });
});

describe('SocrataService.fetchStagingRows — one request per canvas copy (#51)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('sends the caller clauses and $offset with $limit = maxRows, and no tiebreaker', async () => {
    fetchSpy.mockResolvedValueOnce(
      jsonResponse(
        Array.from({ length: 12 }, (_, i) => ({ id: String(i), primary_type: 'THEFT' })),
        200,
        'OK',
      ),
    );

    const rows = await svc.fetchStagingRows(
      {
        domain: 'data.cityofchicago.org',
        datasetId: 'ijzp-q8t2',
        select: 'id, primary_type',
        where: 'year=2025',
        order: 'primary_type',
        offset: 10,
      },
      50_000,
      createMockContext(),
    );

    expect(rows).toHaveLength(12);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(new URL(String(fetchSpy.mock.calls[0]?.[0])).searchParams)).toEqual({
      $select: 'id, primary_type',
      $where: 'year=2025',
      $order: 'primary_type',
      $limit: '50000',
      $offset: '10',
    });
  });

  it('asks once even when the answer is 5,000 rows, the old page size', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse(
        Array.from({ length: 5000 }, (_, i) => ({ id: String(i) })),
        200,
        'OK',
      ),
    );

    const rows = await svc.fetchStagingRows(
      { domain: 'data.seattle.gov', datasetId: 'kzjm-xkqj', group: 'type', select: 'type' },
      50_000,
      createMockContext(),
    );

    expect(rows).toHaveLength(5000);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const params = new URL(String(fetchSpy.mock.calls[0]?.[0])).searchParams;
    expect(params.get('$limit')).toBe('50000');
    expect(params.has('$offset')).toBe(false);
  });

  it('throws invalid_id before any fetch for a malformed dataset id', async () => {
    await expect(
      svc.fetchStagingRows(
        { domain: 'data.seattle.gov', datasetId: 'bad!!' },
        100,
        createMockContext(),
      ),
    ).rejects.toMatchObject({ data: { reason: 'invalid_id' } });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('SocrataService.fetchJson 404/429 classification (#27)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  /** Route SODA requests to `soda`, Discovery requests to an empty `?ids=` answer. */
  function routeSoda(soda: () => Response) {
    fetchSpy.mockImplementation((input) =>
      Promise.resolve(DISCOVERY_ORIGINS.has(originOf(input)) ? discoveryIdsResponse() : soda()),
    );
  }

  it('maps a codeless SODA 404 ({"error":true,"message":"Not found"}) to not_found', async () => {
    // Live shape: data.seattle.gov/resource/erm2-nwe9.json — no `code` key.
    routeSoda(() => jsonResponse({ error: true, message: 'Not found' }, 404, 'Not Found'));

    const err = await rejectionOf(
      svc.queryDataset({ domain: 'data.seattle.gov', datasetId: 'erm2-nwe9' }, createMockContext()),
    );

    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data).toMatchObject({ reason: 'not_found' });
  });

  it('keeps a SODA 404 with code dataset.missing on not_found (regression)', async () => {
    routeSoda(() =>
      jsonResponse(
        { code: 'dataset.missing', error: true, message: 'Not found', data: { id: 'zzzz-9999' } },
        404,
        'Not Found',
      ),
    );

    const err = await rejectionOf(
      svc.queryDataset({ domain: 'data.cdc.gov', datasetId: 'zzzz-9999' }, createMockContext()),
    );
    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data).toMatchObject({ reason: 'not_found' });
  });

  it('keeps a views-API 404 with code not_found on not_found (regression)', async () => {
    routeSoda(() =>
      jsonResponse(
        { code: 'not_found', error: true, message: 'Cannot find view with id erm2-nwe9' },
        404,
        'Not Found',
      ),
    );

    const err = await rejectionOf(
      svc.getDataset('data.seattle.gov', 'erm2-nwe9', createMockContext()),
    );
    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data).toMatchObject({ reason: 'not_found' });
  });

  it('maps an HTML 404 (not a Socrata portal) to unknown_domain without echoing the page', async () => {
    fetchSpy.mockResolvedValue(htmlResponse(404, 'Not Found'));

    const err = await rejectionOf(svc.getDataset('data.gov', 'zzzz-9999', createMockContext()));

    expect(err.data).toMatchObject({ reason: 'unknown_domain' });
    expect(err.message).toContain('data.gov');
    expect(err.message).not.toContain('<');
    expect(JSON.stringify(err.data)).not.toContain('DOCTYPE');
    // Not-a-portal is deterministic: one request, no retries.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('maps an HTML 404 on the query path to unknown_domain too', async () => {
    fetchSpy.mockResolvedValue(htmlResponse(404, 'Not Found'));

    const err = await rejectionOf(
      svc.queryDataset({ domain: 'data.ohio.gov', datasetId: 'zzzz-9999' }, createMockContext()),
    );
    expect(err.data).toMatchObject({ reason: 'unknown_domain' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('maps a SODA request redirected off-host to an HTML page to unknown_domain on the first attempt', async () => {
    // Live: data.indy.gov/resource/… 302 → hub.arcgis.com/legacy 200 text/html.
    fetchSpy.mockImplementation(() =>
      Promise.resolve(redirectedResponse(htmlResponse(200, 'OK'), 'https://hub.arcgis.com/legacy')),
    );

    const err = await rejectionOf(
      svc.queryDataset({ domain: 'data.indy.gov', datasetId: 'zzzz-9999' }, createMockContext()),
    );

    expect(err.data).toMatchObject({ reason: 'unknown_domain' });
    expect(err.message).toContain('data.indy.gov');
    expect(err.message).toContain('hub.arcgis.com');
    // Before the fix: transient ServiceUnavailable retried to exhaustion (4 fetches).
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps HTML on a 200 from the requested host itself on the transient ServiceUnavailable path (regression)', async () => {
    vi.useFakeTimers();
    fetchSpy.mockImplementation(() => Promise.resolve(htmlResponse(200, 'OK')));

    const settled = rejectionOf(
      svc.getDataset('data.seattle.gov', 'kzjm-xkqj', createMockContext()),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    const err = await settled;

    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect((err.data as Record<string, unknown>).reason).toBeUndefined();
    // Transient: withRetry spends every attempt (1 + 3 retries).
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  it('maps a Discovery "Domain not found" 404 to unknown_domain, carrying the upstream message', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(
        jsonResponse({ error: 'Domain not found: data.sandiego.gov' }, 404, 'Not Found'),
      ),
    );

    const err = await rejectionOf(
      svc.findDatasets({ domain: 'data.sandiego.gov', query: 'crime' }, createMockContext()),
    );

    expect(err.data).toMatchObject({ reason: 'unknown_domain' });
    expect(err.message).toContain('Domain not found: data.sandiego.gov');
    // Queries US Discovery first, then falls back to EU Discovery on explicit Domain not found.
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(originOf(fetchSpy.mock.calls[0]?.[0])).toBe(DISCOVERY_ORIGIN);
    expect(originOf(fetchSpy.mock.calls[1]?.[0])).toBe(EU_DISCOVERY_ORIGIN);
  });

  it.each([
    [
      'JSON SODA',
      () =>
        jsonResponse({ code: 'too_many', message: 'Slow down' }, 429, 'Too Many Requests', {
          'Retry-After': '0',
        }),
    ],
    ['HTML', () => htmlResponse(429, 'Too Many Requests', { 'Retry-After': '0' })],
    [
      'empty',
      () =>
        new Response(null, {
          status: 429,
          statusText: 'Too Many Requests',
          headers: { 'Retry-After': '0' },
        }),
    ],
  ])('maps a 429 with a %s body to rate_limited and retries it', async (_label, make) => {
    fetchSpy.mockImplementation(() => Promise.resolve(make()));

    const err = await rejectionOf(
      svc.queryDataset({ domain: 'data.cdc.gov', datasetId: 'bi63-dtpu' }, createMockContext()),
    );

    expect(err.data).toMatchObject({ reason: 'rate_limited', retryAfter: 0 });
    expect(JSON.stringify(err.data)).not.toContain('DOCTYPE');
    // Retryable: every attempt is spent (Retry-After: 0 keeps the waits at zero).
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  it('carries Retry-After onto data.retryAfter and waits that long instead of exponential backoff', async () => {
    vi.useFakeTimers();
    fetchSpy.mockImplementation(() =>
      Promise.resolve(
        jsonResponse({ code: 'too_many', message: 'Slow down' }, 429, 'Too Many Requests', {
          'Retry-After': '7',
        }),
      ),
    );

    const settled = rejectionOf(
      svc.queryDataset({ domain: 'data.cdc.gov', datasetId: 'bi63-dtpu' }, createMockContext()),
    );

    await vi.advanceTimersByTimeAsync(6_999);
    // Exponential backoff (500 ms base) would already have retried several times.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(30_000);
    const err = await settled;
    expect(err.data).toMatchObject({ reason: 'rate_limited', retryAfter: 7 });
  });

  it('maps a 400 without a SODA body to the generic InvalidParams path (regression)', async () => {
    fetchSpy.mockResolvedValue(htmlResponse(400, 'Bad Request'));

    const err = await rejectionOf(
      svc.queryDataset({ domain: 'data.cdc.gov', datasetId: 'bi63-dtpu' }, createMockContext()),
    );
    expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect((err.data as Record<string, unknown>).reason).toBeUndefined();
  });
});

describe('SocrataService not_found enrichment and cross-portal lookup (#28)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  const sodaNotFound = () =>
    jsonResponse(
      { code: 'not_found', error: true, message: 'Cannot find view with id erm2-nwe9' },
      404,
      'Not Found',
    );

  /** SODA answers 404; Discovery answers with `discovery()`. */
  function route(discovery: () => Promise<Response> | Response) {
    fetchSpy.mockImplementation((input) =>
      DISCOVERY_ORIGINS.has(originOf(input))
        ? Promise.resolve(discovery())
        : Promise.resolve(sodaNotFound()),
    );
  }

  const discoveryCalls = () =>
    fetchSpy.mock.calls.filter((c) => DISCOVERY_ORIGINS.has(originOf(c[0])));

  it('names the ID and queried domain, and the portal Discovery says holds the ID', async () => {
    route(() => discoveryIdsResponse('data.cityofnewyork.us'));

    const err = await rejectionOf(
      svc.getDataset('data.seattle.gov', 'erm2-nwe9', createMockContext()),
    );

    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.message).toBe('Dataset erm2-nwe9 not found on data.seattle.gov.');
    expect(err.data).toMatchObject({
      reason: 'not_found',
      domain: 'data.seattle.gov',
      dataset_id: 'erm2-nwe9',
      found_on_domain: 'data.cityofnewyork.us',
    });
    // Exactly one Discovery lookup, by ID.
    expect(discoveryCalls()).toHaveLength(1);
    expect(new URL(String(discoveryCalls()[0]?.[0])).searchParams.get('ids')).toBe('erm2-nwe9');
  });

  it('enriches the query path the same way', async () => {
    fetchSpy.mockImplementation((input) =>
      Promise.resolve(
        originOf(input) === DISCOVERY_ORIGIN
          ? discoveryIdsResponse('data.cityofnewyork.us')
          : jsonResponse({ error: true, message: 'Not found' }, 404, 'Not Found'),
      ),
    );

    const err = await rejectionOf(
      svc.queryDataset({ domain: 'data.seattle.gov', datasetId: 'erm2-nwe9' }, createMockContext()),
    );
    expect(err.message).toBe('Dataset erm2-nwe9 not found on data.seattle.gov.');
    expect(err.data).toMatchObject({
      reason: 'not_found',
      domain: 'data.seattle.gov',
      dataset_id: 'erm2-nwe9',
      found_on_domain: 'data.cityofnewyork.us',
    });
  });

  it('claims no other portal when Discovery does not index the ID', async () => {
    route(() => discoveryIdsResponse(undefined, 'zzzz-9999'));

    const err = await rejectionOf(svc.getDataset('data.cdc.gov', 'zzzz-9999', createMockContext()));

    expect(err.message).toBe('Dataset zzzz-9999 not found on data.cdc.gov.');
    expect(err.data).toMatchObject({ domain: 'data.cdc.gov', dataset_id: 'zzzz-9999' });
    expect((err.data as Record<string, unknown>).found_on_domain).toBeUndefined();
  });

  it('claims no mismatch when Discovery reports the queried domain or its catalog alias', async () => {
    route(() => discoveryIdsResponse('cos-data.seattle.gov', 'kzjm-xkqj'));

    const err = await rejectionOf(
      svc.getDataset('data.seattle.gov', 'kzjm-xkqj', createMockContext()),
    );
    expect((err.data as Record<string, unknown>).found_on_domain).toBeUndefined();

    route(() => discoveryIdsResponse('data.cdc.gov', 'bi63-dtpu'));
    const same = await rejectionOf(
      svc.getDataset('data.cdc.gov', 'bi63-dtpu', createMockContext()),
    );
    expect((same.data as Record<string, unknown>).found_on_domain).toBeUndefined();
  });

  it.each([
    ['a 5xx', () => new Response('oops', { status: 503, statusText: 'Service Unavailable' })],
    [
      'a 429',
      () => jsonResponse({ message: 'slow' }, 429, 'Too Many Requests', { 'Retry-After': '0' }),
    ],
    ['a network failure', () => Promise.reject(new TypeError('fetch failed'))],
    ['a malformed body', () => new Response('not json', { status: 200 })],
  ])(
    'returns the original not_found when the lookup fails with %s — one attempt only',
    async (_l, discovery) => {
      route(discovery);

      const err = await rejectionOf(
        svc.getDataset('data.seattle.gov', 'erm2-nwe9', createMockContext()),
      );

      expect(err.code).toBe(JsonRpcErrorCode.NotFound);
      expect(err.message).toBe('Dataset erm2-nwe9 not found on data.seattle.gov.');
      expect((err.data as Record<string, unknown>).found_on_domain).toBeUndefined();
      expect(discoveryCalls()).toHaveLength(1);
    },
  );

  it('abandons a hung lookup after its own short timeout and returns the original not_found', async () => {
    vi.useFakeTimers();
    // The Discovery fetch never settles on its own — only the lookup's abort ends it.
    fetchSpy.mockImplementation((input, init) => {
      if (originOf(input) !== DISCOVERY_ORIGIN) return Promise.resolve(sodaNotFound());
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });

    const settled = rejectionOf(
      svc.getDataset('data.seattle.gov', 'erm2-nwe9', createMockContext()),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    const err = await settled;

    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect((err.data as Record<string, unknown>).found_on_domain).toBeUndefined();
    expect(discoveryCalls()).toHaveLength(1);
  });

  it('issues no Discovery request when get or query succeeds (regression)', async () => {
    fetchSpy.mockImplementation((input) =>
      Promise.resolve(
        new URL(String(input)).pathname.startsWith('/api/views/')
          ? jsonResponse({ id: 'kzjm-xkqj', name: 'X', columns: [] }, 200, 'OK')
          : jsonResponse([{ a: '1' }], 200, 'OK'),
      ),
    );

    const ctx = createMockContext();
    await svc.getDataset('data.seattle.gov', 'kzjm-xkqj', ctx);
    await svc.queryDataset({ domain: 'data.seattle.gov', datasetId: 'kzjm-xkqj' }, ctx);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(discoveryCalls()).toHaveLength(0);
  });

  it('does not look up Discovery for an unknown_domain failure', async () => {
    fetchSpy.mockResolvedValue(htmlResponse(404, 'Not Found'));

    await rejectionOf(svc.getDataset('data.gov', 'zzzz-9999', createMockContext()));
    expect(discoveryCalls()).toHaveLength(0);
  });
});

describe('normalizeDomain and URL-shaped domains (#35)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it.each([
    'data.cdc.gov',
    'https://data.cdc.gov',
    'http://data.cdc.gov/',
    'DATA.CDC.GOV',
    'data.cdc.gov/browse',
    ' https://data.cdc.gov/resource/bi63-dtpu.json?$limit=1 ',
    // Fully qualified form: SODA serves it (live 200), so the root dot is dropped.
    'data.cdc.gov.',
    'https://data.cdc.gov.:443/',
  ])('reduces %j to data.cdc.gov', (input) => {
    expect(normalizeDomain(input)).toBe('data.cdc.gov');
  });

  it('accepts an internationalized domain in its punycode form', () => {
    expect(normalizeDomain('данные.рф')).toBe('xn--80ahe5aa8f.xn--p1ai');
  });

  it.each([
    'not a host',
    '',
    '   ',
    'https://',
    'localhost',
    '10.0.0.1',
    'ftp://data.cdc.gov',
    'data..cdc.gov',
    'data.cdc.gov..',
  ])('rejects %j as invalid_domain naming the input', (input) => {
    let thrown: unknown;
    try {
      normalizeDomain(input);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(McpError);
    expect((thrown as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
    expect((thrown as McpError).data).toMatchObject({ reason: 'invalid_domain', domain: input });
    expect((thrown as McpError).message).toContain(JSON.stringify(input));
  });

  it('builds the views URL from a URL-shaped domain', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse({ id: 'bi63-dtpu', name: 'X', columns: [] }, 200, 'OK'),
    );

    const meta = await svc.getDataset('https://data.cdc.gov', 'bi63-dtpu', createMockContext());

    expect(originOf(fetchSpy.mock.calls[0]?.[0])).toBe('https://data.cdc.gov');
    expect(meta.domain).toBe('data.cdc.gov');
  });

  it('reports the normalized domain from queryDataset and builds every request URL from it', async () => {
    fetchSpy.mockImplementation(() => Promise.resolve(jsonResponse([{ a: '1' }], 200, 'OK')));

    const ctx = createMockContext();
    const result = await svc.queryDataset(
      { domain: 'HTTPS://Data.CDC.gov/browse', datasetId: 'bi63-dtpu' },
      ctx,
    );
    const staged = await svc.fetchStagingRows(
      { domain: 'https://data.cdc.gov/', datasetId: 'bi63-dtpu' },
      10,
      ctx,
    );

    expect(result.domain).toBe('data.cdc.gov');
    expect(staged).toHaveLength(1);
    for (const call of fetchSpy.mock.calls) expect(originOf(call[0])).toBe('https://data.cdc.gov');
  });

  it('sends the normalized domain to Discovery, alias join included', async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ results: [], resultSetSize: 0 }, 200, 'OK'));

    await svc.findDatasets({ domain: 'https://DATA.SEATTLE.GOV/' }, createMockContext());

    expect(new URL(String(fetchSpy.mock.calls[0]?.[0])).searchParams.get('domains')).toBe(
      'data.seattle.gov,cos-data.seattle.gov',
    );
  });

  it('fails an unparseable domain before any request — no retries', async () => {
    const ctx = createMockContext();

    for (const call of [
      svc.getDataset('not a host', 'bi63-dtpu', ctx),
      svc.queryDataset({ domain: 'not a host', datasetId: 'bi63-dtpu' }, ctx),
      svc.findDatasets({ domain: 'not a host' }, ctx),
    ]) {
      const err = await rejectionOf(call);
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data).toMatchObject({ reason: 'invalid_domain', domain: 'not a host' });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

/**
 * Live-captured SoQL error bodies from data.cityofnewyork.us/resource/43nn-pn8j
 * (2026-09-22). The query-coordinator family echoes the fully expanded SELECT
 * and a caret line inside `; position: Map(…)`; the SELECT list is shortened
 * here, the shape is not.
 */
const EXPANDED_SELECT = 'SELECT `camis`, `dba`, `boro`, `grade` WHERE `boro` = `Manhattan` LIMIT 1';
const SOQL_BODIES = {
  malformed: {
    code: 'query.compiler.malformed',
    error: true,
    message:
      "Could not parse SoQL query \"select DBA, BORO, CUISINE DESCRIPTION, GRADE limit 2\" at line 1 character 27: Expected one of end of input, `,', or `AS', but got `DESCRIPTION'",
    data: { query: 'select DBA, BORO, CUISINE DESCRIPTION, GRADE limit 2', position: {} },
  },
  noSuchColumn: {
    message: `Query coordinator error: query.soql.no-such-column; No such column: Manhattan; position: Map(row -> 1, column -> 59, line -> "${EXPANDED_SELECT}\\n                                                          ^")`,
    errorCode: 'query.soql.no-such-column',
    data: {
      column: 'Manhattan',
      dataset: 'foxtrot.15649',
      position: { row: 1, column: 59, line: `${EXPANDED_SELECT}\n${' '.repeat(58)}^` },
    },
  },
  typeMismatch: {
    message: `Query coordinator error: query.soql.type-mismatch; Type mismatch for op$=, is number; position: Map(row -> 1, column -> 59, line -> "${EXPANDED_SELECT}\\n                                                          ^")`,
    errorCode: 'query.soql.type-mismatch',
    data: { function: 'op$=', type: 'number', dataset: 'foxtrot.15649', position: { row: 1 } },
  },
} as const;

describe('SocrataService soql_error message and data (#29)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  const query = () =>
    rejectionOf(
      svc.queryDataset(
        { domain: 'data.cityofnewyork.us', datasetId: '43nn-pn8j', where: 'boro=Manhattan' },
        createMockContext(),
      ),
    );

  it('drops the position: Map(…) echo and carries data.column from upstream', async () => {
    fetchSpy.mockResolvedValue(jsonResponse(SOQL_BODIES.noSuchColumn, 400, 'Bad Request'));

    const err = await query();

    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.message).toBe(
      'SoQL error: Query coordinator error: query.soql.no-such-column; No such column: Manhattan',
    );
    expect(err.message).not.toContain('position: Map(');
    expect(err.data).toEqual({
      reason: 'soql_error',
      socrataCode: 'query.soql.no-such-column',
      column: 'Manhattan',
    });
  });

  it('trims a type-mismatch message and omits column when upstream supplies none', async () => {
    fetchSpy.mockResolvedValue(jsonResponse(SOQL_BODIES.typeMismatch, 400, 'Bad Request'));

    const err = await query();

    expect(err.message).toBe(
      'SoQL error: Query coordinator error: query.soql.type-mismatch; Type mismatch for op$=, is number',
    );
    expect(err.data).toEqual({ reason: 'soql_error', socrataCode: 'query.soql.type-mismatch' });
  });

  it('keeps a compiler message (no position echo) whole', async () => {
    fetchSpy.mockResolvedValue(jsonResponse(SOQL_BODIES.malformed, 400, 'Bad Request'));

    const err = await query();

    expect(err.message).toBe(`SoQL error: ${SOQL_BODIES.malformed.message}`);
    expect(err.data).toEqual({ reason: 'soql_error', socrataCode: 'query.compiler.malformed' });
  });

  it('keeps a 400 without a SODA body on the generic InvalidParams path (regression)', async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ oops: 'nope' }, 400, 'Bad Request'));

    const err = await query();

    expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect((err.data as Record<string, unknown>).reason).toBeUndefined();
  });
});

describe('SocrataService soql_error columns from one bare field-type read (#73)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  const CHICAGO = { domain: 'data.cityofchicago.org', datasetId: 'ijzp-q8t2', limit: 2 };
  const NYC_PERMITS = { domain: 'data.cityofnewyork.us', datasetId: 'ipu4-2q9a', limit: 2 };

  /** A bare `$limit=0` answer as live: 200, body `[]`, every field's type in the headers. */
  const bareRows = (fields: string[], types: string[]) =>
    jsonResponse([], 200, 'OK', {
      'X-SODA2-Fields': JSON.stringify(fields),
      'X-SODA2-Types': JSON.stringify(types),
    });
  const chicagoFields = () => bareRows(IJZP_FIELDS, IJZP_TYPES);

  /** The headers a successful bare read carries, on an answer whose status must still not count. */
  const FIELD_HEADERS = {
    'X-SODA2-Fields': JSON.stringify(IJZP_FIELDS),
    'X-SODA2-Types': JSON.stringify(IJZP_TYPES),
  };

  /** True for the field-type read: the row endpoint with `$limit=0` and nothing else. */
  const isBareRead = (input: unknown) => new URL(String(input)).search === '?%24limit=0';
  const bareReads = () => fetchSpy.mock.calls.filter((c) => isBareRead(c[0]));

  /** The query answers HTTP 400 with `body`; the bare read answers with `bare`. */
  function route(
    body: unknown,
    bare: (input: unknown, init?: RequestInit) => Promise<Response> = () =>
      Promise.resolve(chicagoFields()),
  ) {
    fetchSpy.mockImplementation((input, init) =>
      isBareRead(input)
        ? bare(input, init)
        : Promise.resolve(jsonResponse(body, 400, 'Bad Request')),
    );
  }

  it.each([
    [
      'district = 11 (a text column)',
      CHICAGO,
      { where: 'district = 11' },
      SOQL_400.districtEquals11,
      chicagoFields,
      [{ field_name: 'district', type: 'text' }],
    ],
    [
      "id like '1234567%' (a number column)",
      CHICAGO,
      { where: "id like '1234567%'" },
      SOQL_400.idLike,
      chicagoFields,
      [{ field_name: 'id', type: 'number' }],
    ],
    [
      'date_extract_y(issuance_date) (a text column)',
      NYC_PERMITS,
      { select: 'date_extract_y(issuance_date) as yr' },
      SOQL_400.dateExtractOnText,
      () => bareRows(IPU4_FIELDS, IPU4_TYPES),
      [{ field_name: 'issuance_date', type: 'text' }],
    ],
  ])(
    'a type mismatch on %s carries the referenced columns and their types',
    async (_label, target, clauses, body, fields, referenced) => {
      route(body, () => Promise.resolve(fields()));

      const err = await rejectionOf(
        svc.queryDataset({ ...target, ...clauses }, createMockContext()),
      );

      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.message).toBe(`SoQL error: ${body.message.split('; position: Map(')[0]}`);
      expect(err.data).toEqual({
        reason: 'soql_error',
        socrataCode: 'query.soql.type-mismatch',
        referenced_columns: referenced,
      });
      // The query, then one bare read of the same dataset with no clauses.
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(String(bareReads()[0]?.[0])).toBe(
        `https://${target.domain}/resource/${target.datasetId}.json?%24limit=0`,
      );
    },
  );

  it('reads the select, where, group, having, and order clauses, never search', async () => {
    route(SOQL_400.districtEquals11);

    // Each clause names one field no other clause names, so a clause left unread loses its field.
    const err = await rejectionOf(
      svc.queryDataset(
        {
          ...CHICAGO,
          search: 'block arrest',
          select: 'iucr, count(*) as n',
          where: "primary_type = 'THEFT'",
          group: 'district',
          having: 'max(ward) > 1',
          order: 'year',
        },
        createMockContext(),
      ),
    );

    expect(err.data?.referenced_columns).toEqual([
      { field_name: 'iucr', type: 'text' },
      { field_name: 'primary_type', type: 'text' },
      { field_name: 'district', type: 'text' },
      { field_name: 'ward', type: 'number' },
      { field_name: 'year', type: 'number' },
    ]);
  });

  it.each([
    ['primary_description', ['primary_type', 'description', 'location_description']],
    ['distrct', ['district']],
    ['comunity_area', ['community_area']],
  ])('an unknown column %s carries the similar field names', async (token, similar) => {
    route(token === 'primary_description' ? SOQL_400.primaryDescription : noSuchColumn(token));

    const err = await rejectionOf(
      svc.queryDataset({ ...CHICAGO, select: `id, ${token}` }, createMockContext()),
    );

    expect(err.data).toEqual({
      reason: 'soql_error',
      socrataCode: 'query.soql.no-such-column',
      column: token,
      similar_columns: similar,
    });
    expect(bareReads()).toHaveLength(1);
  });

  it('an unknown column nothing resembles keeps the error as it is (Manhattan)', async () => {
    route(noSuchColumn('Manhattan'));

    const err = await rejectionOf(
      svc.queryDataset({ ...CHICAGO, where: 'block = Manhattan' }, createMockContext()),
    );

    expect(err.data).toEqual({
      reason: 'soql_error',
      socrataCode: 'query.soql.no-such-column',
      column: 'Manhattan',
    });
    expect(bareReads()).toHaveLength(1);
  });

  it('a type mismatch whose clauses name no field keeps the error as it is', async () => {
    route(SOQL_400.districtEquals11);

    const err = await rejectionOf(
      svc.queryDataset({ ...CHICAGO, select: "'a' || 1 as x" }, createMockContext()),
    );

    expect(err.data).toEqual({ reason: 'soql_error', socrataCode: 'query.soql.type-mismatch' });
  });

  it.each([
    ['an unknown function', SOQL_400.noSuchFunction, 'query.soql.no-such-function'],
    ['a parse error', SOQL_BODIES.malformed, 'query.compiler.malformed'],
    [
      'a column-not-in-group-bys error naming a column',
      {
        message:
          "Query coordinator error: query.soql.column-not-in-group-bys; Column 'beat' is not in group by",
        errorCode: 'query.soql.column-not-in-group-bys',
        data: { column: 'beat' },
      },
      'query.soql.column-not-in-group-bys',
    ],
    [
      'an aggregate-in-ungrouped-context error',
      SOQL_400.whereAggregate,
      'query.soql.aggregate-in-ungrouped-context',
    ],
    [
      'an unknown column without data.column',
      {
        message: 'Query coordinator error: query.soql.no-such-column',
        errorCode: 'query.soql.no-such-column',
      },
      'query.soql.no-such-column',
    ],
  ])('%s makes no extra request', async (_label, body, socrataCode) => {
    route(body);

    const err = await rejectionOf(
      svc.queryDataset(
        { ...CHICAGO, select: 'substr(case_number, 1, 2) as p' },
        createMockContext(),
      ),
    );

    expect(err.data).toMatchObject({ reason: 'soql_error', socrataCode });
    expect(err.data).not.toHaveProperty('referenced_columns');
    expect(err.data).not.toHaveProperty('similar_columns');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  /** A type mismatch whose read added nothing: the error exactly as #29 left it. */
  const plainMismatch = { reason: 'soql_error', socrataCode: 'query.soql.type-mismatch' };

  it.each([
    [
      'a 404',
      () =>
        jsonResponse({ code: 'not_found', error: true, message: 'Not found' }, 404, 'Not Found'),
    ],
    ['a gateway 403', () => htmlResponse(403, 'Forbidden')],
    [
      'a 429',
      () => jsonResponse({ message: 'slow' }, 429, 'Too Many Requests', { 'Retry-After': '0' }),
    ],
    ['a 5xx', () => new Response('busy', { status: 503, statusText: 'Service Unavailable' })],
    [
      'a SODA 403 that carries field headers',
      () =>
        jsonResponse(
          { code: 'permission_denied', error: true, message: 'Forbidden' },
          403,
          'Forbidden',
          FIELD_HEADERS,
        ),
    ],
    [
      'a 422 that carries field headers',
      () => jsonResponse({ message: 'x' }, 422, 'Unprocessable Entity', FIELD_HEADERS),
    ],
    [
      'a 429 without Retry-After that carries field headers',
      () => jsonResponse({ message: 'slow' }, 429, 'Too Many Requests', FIELD_HEADERS),
    ],
    [
      'a 500 that carries field headers',
      () => jsonResponse({ message: 'x' }, 500, 'Internal Server Error', FIELD_HEADERS),
    ],
    [
      'a 502 that carries field headers',
      () => jsonResponse({ message: 'x' }, 502, 'Bad Gateway', FIELD_HEADERS),
    ],
    ['an HTML 200 page', () => htmlResponse(200, 'OK')],
  ])(
    'keeps the soql_error as it is when the bare read answers %s — one attempt, no retry',
    async (_label, bare) => {
      route(SOQL_400.districtEquals11, () => Promise.resolve(bare()));

      const err = await rejectionOf(
        svc.queryDataset({ ...CHICAGO, where: 'district = 11' }, createMockContext()),
      );

      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data).toEqual(plainMismatch);
      expect(bareReads()).toHaveLength(1);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    [
      'no X-SODA2-Types header',
      () => jsonResponse([], 200, 'OK', { 'X-SODA2-Fields': '["district"]' }),
    ],
    [
      'unpaired headers',
      () =>
        jsonResponse([], 200, 'OK', {
          'X-SODA2-Fields': '["id","district"]',
          'X-SODA2-Types': '["number"]',
        }),
    ],
    [
      'headers that are not JSON arrays',
      () => jsonResponse([], 200, 'OK', { 'X-SODA2-Fields': 'district', 'X-SODA2-Types': 'text' }),
    ],
    ['no field headers at all', () => jsonResponse([], 200, 'OK')],
  ])(
    'falls back once to /api/views and degrades cleanly when HTTP 200 bare read has %s and views fails (#80)',
    async (_label, bare) => {
      fetchSpy.mockImplementation((input) => {
        if (isBareRead(input)) return Promise.resolve(bare());
        if (new URL(String(input)).pathname.startsWith('/api/views/')) {
          return Promise.resolve(new Response('down', { status: 503 }));
        }
        return Promise.resolve(jsonResponse(SOQL_400.districtEquals11, 400, 'Bad Request'));
      });

      const err = await rejectionOf(
        svc.queryDataset({ ...CHICAGO, where: 'district = 11' }, createMockContext()),
      );

      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data).toEqual(plainMismatch);
      expect(bareReads()).toHaveLength(1);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    },
  );

  it('keeps the soql_error as it is when the bare read fails on the network', async () => {
    route(SOQL_400.districtEquals11, () => Promise.reject(new TypeError('fetch failed')));

    const err = await rejectionOf(
      svc.queryDataset({ ...CHICAGO, where: 'district = 11' }, createMockContext()),
    );

    expect(err.data).toEqual(plainMismatch);
    expect(bareReads()).toHaveLength(1);
  });

  it('does not wait out a Retry-After on the bare read: its 429 leaves the soql_error at once', async () => {
    vi.useFakeTimers();
    route(SOQL_400.districtEquals11, () =>
      Promise.resolve(
        jsonResponse({ message: 'slow' }, 429, 'Too Many Requests', {
          'Retry-After': '30',
          ...FIELD_HEADERS,
        }),
      ),
    );

    const { state, outcome } = track(
      svc.queryDataset({ ...CHICAGO, where: 'district = 11' }, createMockContext()),
    );
    await vi.advanceTimersByTimeAsync(1);

    expect(state.settled).toBe(true);
    expect(((await outcome).error as McpError).data).toEqual(plainMismatch);
    expect(bareReads()).toHaveLength(1);
  });

  it('waits for a bare read slower than 2.5 s and names the columns (live: 0.3–11.8 s)', async () => {
    vi.useFakeTimers();
    route(SOQL_400.districtEquals11, answerAfter(9_928, chicagoFields));

    const { state, outcome } = track(
      svc.queryDataset({ ...CHICAGO, where: 'district = 11' }, createMockContext()),
    );
    await vi.advanceTimersByTimeAsync(9_928);

    expect(state.settled).toBe(true);
    expect(((await outcome).error as McpError).data?.referenced_columns).toEqual([
      { field_name: 'district', type: 'text' },
    ]);
    expect(bareReads()).toHaveLength(1);
  });

  it('abandons a hung bare read at its 15 s bound and fails soql_error then', async () => {
    vi.useFakeTimers();
    route(SOQL_400.districtEquals11, hangUntilAborted);

    const { state, outcome } = track(
      svc.queryDataset({ ...CHICAGO, where: 'district = 11' }, createMockContext()),
    );
    await vi.advanceTimersByTimeAsync(14_999);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(state.settled).toBe(true);
    expect(((await outcome).error as McpError).data).toEqual(plainMismatch);
    expect(bareReads()).toHaveLength(1);
  });

  it('cuts the bare read at what is left of the call deadline when that is under 15 s', async () => {
    vi.useFakeTimers();
    // The 400 takes 49 s, leaving the read 1 s.
    fetchSpy.mockImplementation((input, init) =>
      isBareRead(input)
        ? hangUntilAborted(input, init)
        : answerAfter(49_000, () => jsonResponse(SOQL_400.districtEquals11, 400, 'Bad Request'))(
            input,
            init,
          ),
    );

    const { state, outcome } = track(
      svc.queryDataset({ ...CHICAGO, where: 'district = 11' }, createMockContext()),
    );
    await vi.advanceTimersByTimeAsync(49_999);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(state.settled).toBe(true);
    expect(((await outcome).error as McpError).data).toEqual(plainMismatch);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('fails as cancelled, not soql_error, when the caller aborts during the bare read', async () => {
    const controller = new AbortController();
    const cancellation = new DOMException('Caller cancelled the query', 'AbortError');
    route(noSuchColumn('distrct'), (input, init) => {
      controller.abort(cancellation);
      return hangUntilAborted(input, init);
    });

    const err = await svc
      .queryDataset(
        { ...CHICAGO, select: 'distrct' },
        createMockContext({ signal: controller.signal }),
      )
      .catch((e: unknown) => e);

    expect(err).toBe(cancellation);
  });

  describe('requests that make no read (characterization)', () => {
    it('a staging copy that answers a 400 fails as soql_error after one request', async () => {
      route(SOQL_400.districtEquals11);

      const err = await rejectionOf(
        svc.fetchStagingRows({ ...CHICAGO, where: 'district = 11' }, 50_000, createMockContext()),
      );

      expect(err.data).toEqual(plainMismatch);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('a recount that answers a 400 leaves total_count out after one request', async () => {
      fetchSpy.mockImplementation((input) =>
        Promise.resolve(
          new URL(String(input)).searchParams.has('$query')
            ? jsonResponse(SOQL_400.districtEquals11, 400, 'Bad Request')
            : jsonResponse([{ id: '1' }, { id: '2' }], 200, 'OK', {
                'X-SODA2-Fields': '["id"]',
                'X-SODA2-Types': '["number"]',
              }),
        ),
      );

      const result = await svc.queryDataset(
        { ...CHICAGO, where: "district = '011'" },
        createMockContext(),
      );

      expect(result.rowCount).toBe(2);
      expect(result).not.toHaveProperty('totalCount');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('headerless $limit=0 fallback to /api/views (#80)', () => {
    const FDPT = { domain: 'data.cityofnewyork.us', datasetId: 'fdpt-nzk4', limit: 1 };
    const FDPT_VIEWS = {
      id: 'fdpt-nzk4',
      columns: [
        { fieldName: 'schooldbn', dataTypeName: 'text', renderTypeName: 'text' },
        { fieldName: 'district', dataTypeName: 'number', renderTypeName: 'number' },
        ...Array.from({ length: 15 }, (_, i) => ({
          fieldName: `geapps_prog${i + 1}`,
          dataTypeName: 'number',
          renderTypeName: 'number',
        })),
        { fieldName: ':@computed_region_efsh_h5xi', dataTypeName: 'number' },
        { fieldName: '', dataTypeName: 'text' },
      ],
    };

    const isViewsRead = (input: unknown) =>
      new URL(String(input)).pathname.startsWith('/api/views/');
    const viewsReads = () => fetchSpy.mock.calls.filter((c) => isViewsRead(c[0]));

    it('falls back to /api/views on headerless $limit=0 for type-mismatch and populates referenced_columns', async () => {
      fetchSpy.mockImplementation((input) => {
        if (isBareRead(input)) return Promise.resolve(jsonResponse([], 200, 'OK'));
        if (isViewsRead(input)) return Promise.resolve(jsonResponse(FDPT_VIEWS, 200, 'OK'));
        return Promise.resolve(
          jsonResponse(
            {
              errorCode: 'query.soql.type-mismatch',
              message: 'Type mismatch for op$=, is text; position: Map(row -> 1, column -> 15)',
            },
            400,
            'Bad Request',
          ),
        );
      });

      const err = await rejectionOf(
        svc.queryDataset({ ...FDPT, where: "geapps_prog1='abc'" }, createMockContext()),
      );

      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data).toEqual({
        reason: 'soql_error',
        socrataCode: 'query.soql.type-mismatch',
        referenced_columns: [{ field_name: 'geapps_prog1', type: 'number' }],
      });
      expect(bareReads()).toHaveLength(1);
      expect(viewsReads()).toHaveLength(1);
      expect(String(viewsReads()[0]?.[0])).toBe(
        'https://data.cityofnewyork.us/api/views/fdpt-nzk4.json',
      );
    });

    it('falls back to /api/views on headerless $limit=0 for no-such-column and populates similar_columns', async () => {
      fetchSpy.mockImplementation((input) => {
        if (isBareRead(input)) return Promise.resolve(jsonResponse([], 200, 'OK'));
        if (isViewsRead(input)) return Promise.resolve(jsonResponse(FDPT_VIEWS, 200, 'OK'));
        return Promise.resolve(jsonResponse(noSuchColumn('geapps_prog'), 400, 'Bad Request'));
      });

      const err = await rejectionOf(
        svc.queryDataset({ ...FDPT, select: 'geapps_prog' }, createMockContext()),
      );

      expect(err.data).toEqual({
        reason: 'soql_error',
        socrataCode: 'query.soql.no-such-column',
        column: 'geapps_prog',
        similar_columns: Array.from({ length: 15 }, (_, i) => `geapps_prog${i + 1}`),
      });
      expect(bareReads()).toHaveLength(1);
      expect(viewsReads()).toHaveLength(1);
    });

    it('normalizes views calendar_date -> floating_timestamp and checkbox -> boolean, skipping : and blank fieldName', async () => {
      const viewsBody = {
        id: 'ijzp-q8t2',
        columns: [
          { fieldName: 'date', dataTypeName: 'calendar_date', renderTypeName: 'calendar_date' },
          { fieldName: 'arrest', dataTypeName: 'checkbox', renderTypeName: 'checkbox' },
          { fieldName: 'fallback_render', renderTypeName: 'number' },
          { fieldName: 'fallback_default' },
          { fieldName: ':@computed_region_awaf_s7ux', dataTypeName: 'number' },
          { fieldName: '   ', dataTypeName: 'text' },
        ],
      };
      fetchSpy.mockImplementation((input) => {
        if (isBareRead(input)) return Promise.resolve(jsonResponse([], 200, 'OK'));
        if (isViewsRead(input)) return Promise.resolve(jsonResponse(viewsBody, 200, 'OK'));
        return Promise.resolve(jsonResponse(SOQL_400.districtEquals11, 400, 'Bad Request'));
      });

      const err = await rejectionOf(
        svc.queryDataset(
          {
            ...CHICAGO,
            where:
              "date = 2025 AND arrest = 'yes' AND fallback_render = 'x' AND fallback_default = 1",
          },
          createMockContext(),
        ),
      );

      expect(err.data?.referenced_columns).toEqual([
        { field_name: 'date', type: 'floating_timestamp' },
        { field_name: 'arrest', type: 'boolean' },
        { field_name: 'fallback_render', type: 'number' },
        { field_name: 'fallback_default', type: 'text' },
      ]);
    });

    it('accepts a same-host alias views record and rejects an off-host mismatched views redirect', async () => {
      const ALIAS = { domain: 'data.nj.gov', datasetId: '5it6-gc2r', limit: 1 };
      fetchSpy.mockImplementation((input) => {
        if (isBareRead(input)) return Promise.resolve(jsonResponse([], 200, 'OK'));
        if (isViewsRead(input)) {
          const res = jsonResponse(
            { id: 't6tk-mr48', columns: [{ fieldName: 'district', dataTypeName: 'text' }] },
            200,
            'OK',
          );
          Object.defineProperty(res, 'url', {
            value: 'https://data.nj.gov/api/views/5it6-gc2r.json',
          });
          return Promise.resolve(res);
        }
        return Promise.resolve(jsonResponse(SOQL_400.districtEquals11, 400, 'Bad Request'));
      });

      const okErr = await rejectionOf(
        svc.queryDataset({ ...ALIAS, where: 'district = 11' }, createMockContext()),
      );
      expect(okErr.data?.referenced_columns).toEqual([{ field_name: 'district', type: 'text' }]);

      fetchSpy.mockImplementation((input) => {
        if (isBareRead(input)) return Promise.resolve(jsonResponse([], 200, 'OK'));
        if (isViewsRead(input)) {
          const res = jsonResponse(
            { id: 't6tk-mr48', columns: [{ fieldName: 'district', dataTypeName: 'text' }] },
            200,
            'OK',
          );
          Object.defineProperty(res, 'url', {
            value: 'https://elsewhere.example/api/views/5it6-gc2r.json',
          });
          return Promise.resolve(res);
        }
        return Promise.resolve(jsonResponse(SOQL_400.districtEquals11, 400, 'Bad Request'));
      });

      const rejectedErr = await rejectionOf(
        svc.queryDataset({ ...ALIAS, where: 'district = 11' }, createMockContext()),
      );
      expect(rejectedErr.data).toEqual(plainMismatch);
    });

    it('shares the 15 s field-type budget across $limit=0 and the /api/views fallback', async () => {
      vi.useFakeTimers();
      fetchSpy.mockImplementation((input, init) => {
        if (isBareRead(input))
          return answerAfter(10_000, () => jsonResponse([], 200, 'OK'))(input, init);
        if (isViewsRead(input)) return hangUntilAborted(input, init);
        return Promise.resolve(jsonResponse(SOQL_400.districtEquals11, 400, 'Bad Request'));
      });

      const { state, outcome } = track(
        svc.queryDataset({ ...CHICAGO, where: 'district = 11' }, createMockContext()),
      );
      await vi.advanceTimersByTimeAsync(14_999);
      expect(state.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(state.settled).toBe(true);
      expect(((await outcome).error as McpError).data).toEqual(plainMismatch);
      expect(bareReads()).toHaveLength(1);
      expect(viewsReads()).toHaveLength(1);
    });

    it('fails as cancelled when the caller aborts during the /api/views fallback', async () => {
      const controller = new AbortController();
      const cancellation = new DOMException('Caller cancelled during views', 'AbortError');
      fetchSpy.mockImplementation((input, init) => {
        if (isBareRead(input)) return Promise.resolve(jsonResponse([], 200, 'OK'));
        if (isViewsRead(input)) {
          controller.abort(cancellation);
          return hangUntilAborted(input, init);
        }
        return Promise.resolve(jsonResponse(noSuchColumn('geapps_prog'), 400, 'Bad Request'));
      });

      const err = await svc
        .queryDataset(
          { ...FDPT, select: 'geapps_prog' },
          createMockContext({ signal: controller.signal }),
        )
        .catch((e: unknown) => e);

      expect(err).toBe(cancellation);
    });

    it('skips /api/views when $limit=0 exhausts the full 15 s budget', async () => {
      vi.useFakeTimers();
      fetchSpy.mockImplementation((input, init) => {
        if (isBareRead(input))
          return answerAfter(15_000, () => jsonResponse([], 200, 'OK'))(input, init);
        if (isViewsRead(input)) return Promise.resolve(jsonResponse(FDPT_VIEWS, 200, 'OK'));
        return Promise.resolve(jsonResponse(SOQL_400.districtEquals11, 400, 'Bad Request'));
      });

      const { state, outcome } = track(
        svc.queryDataset({ ...FDPT, where: "geapps_prog1='abc'" }, createMockContext()),
      );
      await vi.advanceTimersByTimeAsync(15_000);

      expect(state.settled).toBe(true);
      expect(((await outcome).error as McpError).data).toEqual(plainMismatch);
      expect(bareReads()).toHaveLength(1);
      expect(viewsReads()).toHaveLength(0);
    });

    it('fetchViewsFieldTypes returns undefined for non-Socrata JSON, empty columns, non-200, or invalid datasetId', async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({ id: 'fdpt-nzk4', columns: [] }, 200, 'OK'));
      expect(
        await svc.fetchViewsFieldTypes('data.cityofnewyork.us', 'fdpt-nzk4', createMockContext()),
      ).toBeUndefined();

      fetchSpy.mockResolvedValueOnce(
        jsonResponse(
          { id: 'not-4x4', columns: [{ fieldName: 'a', dataTypeName: 'text' }] },
          200,
          'OK',
        ),
      );
      expect(
        await svc.fetchViewsFieldTypes('data.cityofnewyork.us', 'fdpt-nzk4', createMockContext()),
      ).toBeUndefined();

      fetchSpy.mockResolvedValueOnce(new Response('not found', { status: 404 }));
      expect(
        await svc.fetchViewsFieldTypes('data.cityofnewyork.us', 'fdpt-nzk4', createMockContext()),
      ).toBeUndefined();

      expect(
        await svc.fetchViewsFieldTypes('data.cityofnewyork.us', 'bad-id', createMockContext()),
      ).toBeUndefined();
    });
  });
});

describe('SocrataService.findDatasets column_names mapping (#29)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  /** One Discovery result; `resource` fields as the live catalog returns them. */
  function discoveryWith(resource: Record<string, unknown>): Response {
    return jsonResponse(
      {
        results: [
          {
            resource: { id: '43nn-pn8j', name: 'DOHMH Restaurant Inspections', ...resource },
            metadata: { domain: 'data.cityofnewyork.us' },
            classification: {},
          },
        ],
        resultSetSize: 1,
      },
      200,
      'OK',
    );
  }

  it('maps columns_field_name — the SoQL identifiers — and drops :@computed_region_* entries', async () => {
    // Index-aligned pair as live Discovery returns it for 43nn-pn8j (subset).
    fetchSpy.mockResolvedValue(
      discoveryWith({
        columns_name: ['BIN', 'CUISINE DESCRIPTION', 'Census Tract', 'GRADE DATE', 'DBA', ''],
        columns_field_name: [
          'bin',
          'cuisine_description',
          'census_tract',
          'grade_date',
          ':@computed_region_f5dn_yrer',
          'dba',
        ],
      }),
    );

    const { results } = await svc.findDatasets(
      { domain: 'data.cityofnewyork.us', query: 'DOHMH restaurant inspection results' },
      createMockContext(),
    );

    expect(results[0]?.columnNames).toEqual([
      'bin',
      'cuisine_description',
      'census_tract',
      'grade_date',
      'dba',
    ]);
  });

  it('returns an empty list when a sparse result has no columns_field_name — labels are never a fallback', async () => {
    fetchSpy.mockResolvedValue(discoveryWith({ columns_name: ['BIN', 'CUISINE DESCRIPTION'] }));

    const { results } = await svc.findDatasets({ query: 'x' }, createMockContext());

    expect(results[0]?.columnNames).toEqual([]);
  });

  it('skips non-string entries in columns_field_name', async () => {
    fetchSpy.mockResolvedValue(discoveryWith({ columns_field_name: ['a', null, 7, 'b'] }));

    const { results } = await svc.findDatasets({ query: 'x' }, createMockContext());

    expect(results[0]?.columnNames).toEqual(['a', 'b']);
  });
});

describe('SocrataService catalog asset type and parent IDs (#68)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  /** A story's 21 parents, the most any sampled record listed. */
  const STORY_PARENTS = Array.from({ length: 21 }, (_, i) => `p${String(i).padStart(3, '0')}-abcd`);

  it.each([
    ['a map with one parent', { type: 'map', parent_fxf: ['x2n5-8w5q'] }, 'map', ['x2n5-8w5q']],
    ['a filtered view', { type: 'filter', parent_fxf: ['ijzp-q8t2'] }, 'filter', ['ijzp-q8t2']],
    [
      'a dataset, whose parent_fxf is empty',
      { type: 'dataset', parent_fxf: [] },
      'dataset',
      undefined,
    ],
    ['a record without type or parent_fxf', {}, undefined, undefined],
    ['a blank type and a null parent_fxf', { type: '', parent_fxf: null }, undefined, undefined],
    [
      'a non-string type and a string parent_fxf',
      { type: 7, parent_fxf: 'x2n5-8w5q' },
      undefined,
      undefined,
    ],
    [
      'a story with 21 parents, in order',
      { type: 'story', parent_fxf: STORY_PARENTS },
      'story',
      STORY_PARENTS,
    ],
    [
      'entries that are not four-by-four IDs',
      { type: 'map', parent_fxf: ['5pue-gfbe', null, 7, 'not an id', '59qn-t8y9'] },
      'map',
      ['5pue-gfbe', '59qn-t8y9'],
    ],
  ])('findDatasets maps %s', async (_l, resource, assetType, parents) => {
    fetchSpy.mockResolvedValue(
      jsonResponse(
        {
          results: [
            {
              resource: { id: 'dfnk-7re6', name: 'Crimes - Map', ...resource },
              metadata: { domain: 'data.cityofchicago.org' },
              classification: {},
            },
          ],
          resultSetSize: 1,
        },
        200,
        'OK',
      ),
    );

    const [result] = (await svc.findDatasets({ query: 'crimes' }, createMockContext())).results;

    if (assetType) expect(result?.assetType).toBe(assetType);
    else expect(result).not.toHaveProperty('assetType');
    if (parents) expect(result?.parentDatasetIds).toEqual(parents);
    else expect(result).not.toHaveProperty('parentDatasetIds');
    // The fields beside them are unchanged.
    expect(result).toMatchObject({ datasetId: 'dfnk-7re6', name: 'Crimes - Map', tags: [] });
  });

  it.each([
    ['the views assetType', { assetType: 'map' }, 'map'],
    ['a dataset', { assetType: 'dataset' }, 'dataset'],
    ['no assetType', {}, undefined],
    ['a blank assetType', { assetType: '' }, undefined],
    ['a non-string assetType', { assetType: { name: 'map' } }, undefined],
  ])('getDataset reports %s', async (_l, extra, assetType) => {
    fetchSpy.mockResolvedValue(
      jsonResponse({ id: 'a7mk-8suc', name: 'NJ map', columns: [], ...extra }, 200, 'OK'),
    );

    const meta = await svc.getDataset('data.nj.gov', 'a7mk-8suc', createMockContext());

    if (assetType) expect(meta.assetType).toBe(assetType);
    else expect(meta).not.toHaveProperty('assetType');
    expect(meta).toMatchObject({ datasetId: 'a7mk-8suc', name: 'NJ map', columns: [] });
  });
});

describe('SocrataService.findDatasets description truncation (#87) and permalink URL (#89)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('preserves raw HTML descriptions verbatim without setting truncation on short text (characterization)', async () => {
    const html =
      '<strong>Building</strong> <u><a href="https://data.sf.gov/d/i98e-djp9">permits</a></u>';
    fetchSpy.mockResolvedValue(
      jsonResponse(
        {
          results: [
            {
              resource: { id: 'i98e-djp9', name: 'Building Permits', description: html },
              metadata: { domain: 'data.sf.gov' },
              classification: {},
            },
          ],
          resultSetSize: 1,
        },
        200,
        'OK',
      ),
    );

    const { results } = await svc.findDatasets(
      { domain: 'data.sf.gov', query: 'permits' },
      createMockContext(),
    );

    expect(results[0]?.description).toBe(html);
    expect(results[0]).not.toHaveProperty('descriptionMayBeTruncated');
    expect(results[0]).not.toHaveProperty('url');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('flags only raw 3999 and 4000 character descriptions (#87, #93)', async () => {
    const midTagSuffix = '<u><a href="htt';
    const exact4000MidTag = `${'a'.repeat(4000 - midTagSuffix.length)}${midTagSuffix}`;
    const exact4000TrailingSpace = `${'b'.repeat(3999)} `;
    const len3999 = 'c'.repeat(3999);
    const len4001 = 'd'.repeat(4001);
    expect(exact4000MidTag).toHaveLength(4000);
    expect(exact4000TrailingSpace).toHaveLength(4000);

    fetchSpy.mockResolvedValue(
      jsonResponse(
        {
          results: [
            {
              resource: { id: 'i98e-djp9', name: 'Mid-tag 4000', description: exact4000MidTag },
              metadata: { domain: 'data.sf.gov' },
              classification: {},
            },
            {
              resource: {
                id: 'vbim-akqf',
                name: 'Trailing-space 4000',
                description: exact4000TrailingSpace,
              },
              metadata: { domain: 'data.cdc.gov' },
              classification: {},
            },
            {
              resource: { id: 'aaaa-3999', name: 'Len 3999', description: len3999 },
              metadata: { domain: 'data.sf.gov' },
              classification: {},
            },
            {
              resource: { id: 'bbbb-4001', name: 'Len 4001', description: len4001 },
              metadata: { domain: 'data.sf.gov' },
              classification: {},
            },
            {
              resource: { id: 'cccc-0000', name: 'Empty', description: '' },
              metadata: { domain: 'data.sf.gov' },
              classification: {},
            },
            {
              resource: { id: 'dddd-0000', name: 'Absent' },
              metadata: { domain: 'data.sf.gov' },
              classification: {},
            },
            {
              resource: { id: 'eeee-0000', name: 'Non-string', description: 4000 },
              metadata: { domain: 'data.sf.gov' },
              classification: {},
            },
            { resource: { id: 'ffff-3998', description: 'a'.repeat(3998) } },
          ],
          resultSetSize: 8,
        },
        200,
        'OK',
      ),
    );

    const { results } = await svc.findDatasets({ query: 'permits' }, createMockContext());

    expect(results.map((r) => [r.datasetId, r.descriptionMayBeTruncated])).toEqual([
      ['i98e-djp9', true],
      ['vbim-akqf', true],
      ['aaaa-3999', true],
      ['bbbb-4001', undefined],
      ['cccc-0000', undefined],
      ['dddd-0000', undefined],
      ['eeee-0000', undefined],
      ['ffff-3998', undefined],
    ]);
    expect(results[1]?.description).toBe(exact4000TrailingSpace);
    expect(results[2]?.description).toBe(len3999);
    expect(results[7]).not.toHaveProperty('descriptionMayBeTruncated');
    expect(results[3]).not.toHaveProperty('descriptionMayBeTruncated');
    expect(results[4]).not.toHaveProperty('descriptionMayBeTruncated');
    expect(results[5]).not.toHaveProperty('descriptionMayBeTruncated');
    expect(results[6]).not.toHaveProperty('descriptionMayBeTruncated');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'standard /d/ permalink',
      'https://data.ny.gov/d/7ruf-yihe',
      'https://data.ny.gov/d/7ruf-yihe',
    ],
    [
      'story permalink',
      'https://data.ny.gov/stories/s/9hpx-asd8',
      'https://data.ny.gov/stories/s/9hpx-asd8',
    ],
    [
      'http permalink with Markdown punctuation',
      'http://example.com/a (1)/[b]/<c>',
      'http://example.com/a (1)/[b]/<c>',
    ],
    ['javascript scheme', 'javascript:alert(1)', undefined],
    ['data scheme', 'data:text/html,hi', undefined],
    ['file scheme', 'file:///etc/passwd', undefined],
    ['relative path', '/d/7ruf-yihe', undefined],
    ['protocol-relative', '//data.ny.gov/d/7ruf-yihe', undefined],
    ['missing slashes', 'https:data.ny.gov/d/7ruf-yihe', undefined],
    ['user:pass credentials', 'https://user:pass@data.ny.gov/d/7ruf-yihe', undefined],
    ['user-only credentials', 'https://user@data.ny.gov/d/7ruf-yihe', undefined],
    ['empty credentials marker', 'https://:@data.ny.gov/d/7ruf-yihe', undefined],
    ['LF newline', 'https://example.com/\nfoo', undefined],
    ['CRLF newline', 'https://example.com/\r\nfoo', undefined],
    ['TAB character', 'https://example.com/a\tb', undefined],
    ['blank string', '   ', undefined],
    ['non-string permalink', 123, undefined],
  ])('maps Discovery permalink for %s (#89)', async (_label, permalink, expected) => {
    fetchSpy.mockResolvedValue(
      jsonResponse(
        {
          results: [
            {
              resource: { id: '7ruf-yihe', name: 'Asset' },
              metadata: { domain: 'data.ny.gov' },
              classification: {},
              permalink,
            },
          ],
          resultSetSize: 1,
        },
        200,
        'OK',
      ),
    );

    const { results } = await svc.findDatasets({ query: 'asset' }, createMockContext());

    if (expected) expect(results[0]?.url).toBe(expected);
    else expect(results[0]).not.toHaveProperty('url');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('SocrataService.findDatasets Discovery request params (#54, #55)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    // Answers the Discovery host only; any other request fails the test.
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (new URL(String(input)).hostname === 'api.us.socrata.com') {
        return jsonResponse({ results: [], resultSetSize: 0 }, 200, 'OK');
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  /** The single Discovery request the search sent. */
  function sentUrl(): string {
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    return String(fetchSpy.mock.calls[0]?.[0]);
  }

  it('sends one categories param per category, which Discovery ORs (#54)', async () => {
    fetchSpy.mockResolvedValueOnce(
      Response.json({ results: [{ resource: { id: 'abcd-1234' } }], resultSetSize: 514 }),
    );
    // Live 2026-10-30, NYC: Public Safety 141 + Transportation 373 → 514 as
    // repeated params; the comma-joined form reads as one category name → 0.
    await svc.findDatasets(
      {
        domain: 'data.cityofnewyork.us',
        categories: ['Public Safety', 'Transportation'],
        limit: 1,
      },
      createMockContext(),
    );

    const url = sentUrl();
    expect(new URL(url).searchParams.getAll('categories')).toEqual([
      'Public Safety',
      'Transportation',
    ]);
    expect(url).toContain('categories=Public+Safety&categories=Transportation');
  });

  it('sends one tags param per tag and keeps a comma inside a tag intact (#54)', async () => {
    await svc.findDatasets({ tags: ['doe', 'education', 'a,b'] }, createMockContext());

    expect(new URL(sentUrl()).searchParams.getAll('tags')).toEqual(['doe', 'education', 'a,b']);
  });

  it('sends a single category or tag as one param', async () => {
    await svc.findDatasets(
      { categories: ['Public Safety'], tags: ['covid19'] },
      createMockContext(),
    );

    const params = new URL(sentUrl()).searchParams;
    expect(params.getAll('categories')).toEqual(['Public Safety']);
    expect(params.getAll('tags')).toEqual(['covid19']);
  });

  it('sends limit and offset as given, omitting a zero offset', async () => {
    // The tool bounds limit to the per-call cap and the 10,000-match window
    // before calling; the service sends the page it is asked for.
    await svc.findDatasets({ only: 'datasets', limit: 50, offset: 9950 }, createMockContext());
    const paged = new URL(sentUrl()).searchParams;
    expect(paged.get('limit')).toBe('50');
    expect(paged.get('offset')).toBe('9950');

    fetchSpy.mockClear();
    await svc.findDatasets({ query: 'x', limit: 10, offset: 0 }, createMockContext());
    const first = new URL(sentUrl()).searchParams;
    expect(first.get('limit')).toBe('10');
    expect(first.has('offset')).toBe(false);
  });
});

/**
 * A `fetch` rejection in the shape Bun 1.4 raises for a failed request: a
 * TypeError carrying the errno code on the error itself (live, Bun 1.4.0:
 * `getaddrinfo ENOTFOUND www.data.cityofnewyork.us`, code/errno/syscall/hostname).
 */
function bunFetchError(code: string, hostname: string): TypeError {
  return Object.assign(new TypeError(`getaddrinfo ${code} ${hostname}`), {
    code,
    errno: 4,
    syscall: 'getaddrinfo',
    hostname,
    path: `https://${hostname}/`,
  });
}

/** The same failure as Node's undici raises it: `fetch failed`, the errno on `cause` (live, Node 26). */
function nodeFetchError(code: string, hostname: string): TypeError {
  return new TypeError('fetch failed', {
    cause: Object.assign(new Error(`getaddrinfo ${code} ${hostname}`), {
      code,
      errno: -3008,
      syscall: 'getaddrinfo',
      hostname,
    }),
  });
}

/** Live 403 from data.cityofberkeley.info's FortiWeb gateway (client IP redacted): not valid JSON. */
const GATEWAY_403_BODY =
  '{"page_title":"Web Page Blocked!","display_message":"The page cannot be displayed. Please contact the administrator for additional information.","client_IP":"192.0.2.1","URL":"data.cityofberkeley.info/api/views/zzzz-9999.json","attack_ID":"20000009","message_ID":"001003870154",}';

const gateway403 = () =>
  new Response(GATEWAY_403_BODY, {
    status: 403,
    statusText: 'Forbidden',
    headers: { 'Content-Type': 'text/html' },
  });

/** Live 200 from oxnardca.opengov.com/data after data.oxnard.org redirects every SODA path there. */
const OPENGOV_PAGE_JSON = {
  entryScript: '/reporting-classic-app/assets/javascripts/rapp_standalone.js',
  athenaStyles: '/reporting-classic-app/assets/stylesheets/rapp_standalone.css',
};

const opengovRedirect = () =>
  redirectedResponse(
    jsonResponse(OPENGOV_PAGE_JSON, 200, 'OK'),
    'https://oxnardca.opengov.com/data',
  );

describe('hosts that do not serve the SODA API (#37, #38, #39)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  const discoveryCalls = () =>
    fetchSpy.mock.calls.filter((c) => DISCOVERY_ORIGINS.has(originOf(c[0])));
  const sodaCalls = () => fetchSpy.mock.calls.filter((c) => !DISCOVERY_ORIGINS.has(originOf(c[0])));

  /** Run a call under fake timers so every retry backoff elapses; return its McpError-or-Error. */
  async function settledUnderFakeTimers(run: () => Promise<unknown>): Promise<unknown> {
    vi.useFakeTimers();
    const settled = run().then(
      () => new Error('expected a rejection'),
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(30_000);
    return settled;
  }

  describe('transient request failures keep retrying (regression)', () => {
    it.each([
      ['EAI_AGAIN (Bun)', () => bunFetchError('EAI_AGAIN', 'data.cdc.gov')],
      ['EAI_AGAIN (Node)', () => nodeFetchError('EAI_AGAIN', 'data.cdc.gov')],
      [
        'ECONNRESET (Bun)',
        () =>
          Object.assign(new TypeError('The socket connection was closed unexpectedly.'), {
            code: 'ECONNRESET',
          }),
      ],
      ['a fetch timeout', () => new DOMException('The operation timed out.', 'TimeoutError')],
    ])('%s is retried to exhaustion — 4 attempts', async (_l, make) => {
      fetchSpy.mockImplementation(() => Promise.reject(make()));

      await settledUnderFakeTimers(() =>
        svc.getDataset('data.cdc.gov', 'bi63-dtpu', createMockContext()),
      );

      expect(fetchSpy).toHaveBeenCalledTimes(4);
    });

    it('ENOTFOUND for the Discovery host itself is this server’s network, not the portal — retried', async () => {
      fetchSpy.mockImplementation(() =>
        Promise.reject(bunFetchError('ENOTFOUND', 'api.us.socrata.com')),
      );

      await settledUnderFakeTimers(() =>
        svc.findDatasets({ domain: 'data.cdc.gov', query: 'x' }, createMockContext()),
      );

      expect(fetchSpy).toHaveBeenCalledTimes(4);
    });
  });

  it('keeps data.sfgov.org → data.sf.gov (a real Socrata host) succeeding (regression)', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(
        redirectedResponse(
          jsonResponse({ id: 'wg3w-h783', name: 'Police Incidents', columns: [] }, 200, 'OK'),
          'https://data.sf.gov/api/views/wg3w-h783.json',
        ),
      ),
    );

    const meta = await svc.getDataset('data.sfgov.org', 'wg3w-h783', createMockContext());

    expect(meta.name).toBe('Police Incidents');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  describe('a portal hostname that does not resolve (#37)', () => {
    const host = 'www.data.cityofnewyork.us';

    it.each([
      ['Bun', () => bunFetchError('ENOTFOUND', host)],
      ['Node', () => nodeFetchError('ENOTFOUND', host)],
    ])(
      'getDataset maps ENOTFOUND (%s shape) to unknown_domain on the first attempt',
      async (_l, make) => {
        fetchSpy.mockImplementation(() => Promise.reject(make()));

        const err = await settledUnderFakeTimers(() =>
          svc.getDataset(host, 'erm2-nwe9', createMockContext()),
        );

        expect(err).toBeInstanceOf(McpError);
        expect((err as McpError).code).toBe(JsonRpcErrorCode.NotFound);
        expect((err as McpError).data).toMatchObject({ reason: 'unknown_domain', host });
        expect((err as McpError).message).toContain(host);
        expect((err as McpError).message).not.toContain('attempts');
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      },
    );

    it('queryDataset and fetchStagingRows map it the same way', async () => {
      fetchSpy.mockImplementation(() => Promise.reject(bunFetchError('ENOTFOUND', host)));

      const queried = await settledUnderFakeTimers(() =>
        svc.queryDataset({ domain: host, datasetId: 'erm2-nwe9' }, createMockContext()),
      );
      expect((queried as McpError).data).toMatchObject({ reason: 'unknown_domain' });
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      const staged = await settledUnderFakeTimers(() =>
        svc.fetchStagingRows({ domain: host, datasetId: 'erm2-nwe9' }, 100, createMockContext()),
      );
      expect((staged as McpError).data).toMatchObject({ reason: 'unknown_domain' });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('a views or resource response that is not the dataset requested (#38)', () => {
    it('getDataset: an off-host redirect to a non-Socrata JSON page is unknown_domain on the first attempt', async () => {
      fetchSpy.mockImplementation(() => Promise.resolve(opengovRedirect()));

      const err = await rejectionOf(
        svc.getDataset('data.oxnard.org', 'zzzz-9999', createMockContext()),
      );

      expect(err.code).toBe(JsonRpcErrorCode.NotFound);
      expect(err.data).toMatchObject({
        reason: 'unknown_domain',
        host: 'data.oxnard.org',
        redirectedTo: 'oxnardca.opengov.com',
      });
      expect(err.message).toContain('data.oxnard.org');
      expect(err.message).toContain('oxnardca.opengov.com');
      // Deterministic: one request, and no Discovery ID lookup (not a not_found).
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('getDataset: a same-host views response without the requested id is not_found, not an empty success', async () => {
      fetchSpy.mockImplementation((input) =>
        Promise.resolve(
          DISCOVERY_ORIGINS.has(originOf(input))
            ? discoveryIdsResponse(undefined, 'zzzz-9999')
            : jsonResponse({ columns: [] }, 200, 'OK'),
        ),
      );

      const err = await rejectionOf(
        svc.getDataset('data.cdc.gov', 'zzzz-9999', createMockContext()),
      );

      expect(err.code).toBe(JsonRpcErrorCode.NotFound);
      expect(err.message).toBe('Dataset zzzz-9999 not found on data.cdc.gov.');
      expect(err.data).toMatchObject({ reason: 'not_found', domain: 'data.cdc.gov' });
      expect(sodaCalls()).toHaveLength(1);
      // Empty US 200 consults EU before concluding the ID is not indexed.
      expect(discoveryCalls()).toHaveLength(2);
    });

    it('queryDataset: an off-host redirect to a non-array JSON page is unknown_domain on the first attempt', async () => {
      fetchSpy.mockImplementation(() => Promise.resolve(opengovRedirect()));

      const err = await rejectionOf(
        svc.queryDataset(
          { domain: 'data.oxnard.org', datasetId: 'zzzz-9999' },
          createMockContext(),
        ),
      );

      expect(err.data).toMatchObject({
        reason: 'unknown_domain',
        redirectedTo: 'oxnardca.opengov.com',
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('fetchStagingRows: a non-array answer is unknown_domain on the first attempt', async () => {
      fetchSpy.mockImplementation(() => Promise.resolve(opengovRedirect()));

      const err = await rejectionOf(
        svc.fetchStagingRows(
          { domain: 'data.oxnard.org', datasetId: 'zzzz-9999' },
          100,
          createMockContext(),
        ),
      );

      expect(err.data).toMatchObject({ reason: 'unknown_domain' });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('an off-host redirect to a 200 that is neither JSON nor HTML is unknown_domain, not a retried parse error', async () => {
      fetchSpy.mockImplementation(() =>
        Promise.resolve(
          redirectedResponse(
            new Response('plain text landing page', {
              status: 200,
              headers: { 'Content-Type': 'text/plain' },
            }),
            'https://parked.example.net/',
          ),
        ),
      );

      const err = await settledUnderFakeTimers(() =>
        svc.getDataset('data.parked.example', 'zzzz-9999', createMockContext()),
      );

      expect((err as McpError).data).toMatchObject({ reason: 'unknown_domain' });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('a same-host views record that names another dataset ID (#70)', () => {
    /**
     * data.nj.gov `/api/views/5it6-gc2r.json` (live 2026-11-08, trimmed): HTTP 200
     * from the requested host, no redirect, carrying `t6tk-mr48`'s `id`. The
     * columns are the ones `/resource/5it6-gc2r.json` serves — `geocoded_column`
     * a `point` with `geocoded_column_*` text subcolumns — where `t6tk-mr48`'s own
     * record has a `location`. The alias is not in the Discovery catalog.
     */
    const NJ_ALIAS_VIEWS = {
      id: 't6tk-mr48',
      name: 'Vehicle Inspection Facility Locations',
      assetType: 'dataset',
      category: 'Transportation',
      columns: [
        {
          id: 415305755,
          fieldName: 'lic_id',
          dataTypeName: 'text',
          renderTypeName: 'text',
          cachedContents: { non_null: '1154', null: '0' },
        },
        {
          id: 415305771,
          fieldName: 'geocoded_column',
          dataTypeName: 'point',
          renderTypeName: 'point',
          cachedContents: { non_null: '1129', null: '25' },
        },
        {
          id: 415305772,
          fieldName: 'geocoded_column_address',
          dataTypeName: 'text',
          renderTypeName: 'text',
          cachedContents: { non_null: '1129', null: '25' },
        },
        {
          id: 415305776,
          fieldName: ':@computed_region_afba_4m32',
          dataTypeName: 'number',
          renderTypeName: 'number',
        },
      ],
    };

    /** Views requests answer `views()`; Discovery `?ids=` lists nothing, as live for the alias. */
    function serve(views: () => Response) {
      fetchSpy.mockImplementation((input) =>
        Promise.resolve(
          DISCOVERY_ORIGINS.has(originOf(input))
            ? discoveryIdsResponse(undefined, '5it6-gc2r')
            : views(),
        ),
      );
    }

    const ALIAS_COLUMNS = [
      { fieldName: 'lic_id', dataType: 'text', nonNullCount: 1154 },
      { fieldName: 'geocoded_column', dataType: 'point', nonNullCount: 1129 },
      { fieldName: 'geocoded_column_address', dataType: 'text', nonNullCount: 1129 },
    ];

    it('is the dataset: one views request, the requested ID kept, the record’s id as canonicalDatasetId', async () => {
      serve(() => jsonResponse(NJ_ALIAS_VIEWS, 200, 'OK'));

      const meta = await svc.getDataset('data.nj.gov', '5it6-gc2r', createMockContext());

      expect(meta).toMatchObject({
        datasetId: '5it6-gc2r',
        canonicalDatasetId: 't6tk-mr48',
        domain: 'data.nj.gov',
        name: 'Vehicle Inspection Facility Locations',
        assetType: 'dataset',
        category: 'Transportation',
      });
      expect(meta.columns).toEqual(ALIAS_COLUMNS);
      expect(sodaCalls().map((c) => String(c[0]))).toEqual([
        'https://data.nj.gov/api/views/5it6-gc2r.json',
      ]);
      // A success, so the not_found Discovery lookup never runs.
      expect(discoveryCalls()).toHaveLength(0);
    });

    it('accepts a sparse record — name and columns are not conditions', async () => {
      serve(() => jsonResponse({ id: 't6tk-mr48' }, 200, 'OK'));

      const meta = await svc.getDataset('data.nj.gov', '5it6-gc2r', createMockContext());

      expect(meta).toMatchObject({
        datasetId: '5it6-gc2r',
        canonicalDatasetId: 't6tk-mr48',
        name: '',
        columns: [],
      });
      expect(discoveryCalls()).toHaveLength(0);
    });

    it('carries no canonicalDatasetId when the record echoes the requested ID (characterization)', async () => {
      serve(() => jsonResponse({ ...NJ_ALIAS_VIEWS, id: '5it6-gc2r' }, 200, 'OK'));

      const meta = await svc.getDataset('data.nj.gov', '5it6-gc2r', createMockContext());

      expect(meta.datasetId).toBe('5it6-gc2r');
      expect(meta).not.toHaveProperty('canonicalDatasetId');
      expect(meta.columns).toEqual(ALIAS_COLUMNS);
    });

    it.each([
      ['a number', 415305754],
      ['null', null],
      ['an empty string', ''],
      ['a four-by-four with a suffix', 't6tk-mr48-x'],
      ['a display name', 'Vehicle Inspection Facility Locations'],
    ])(
      'stays not_found, with the Discovery lookup, when the record’s id is %s (characterization)',
      async (_l, id) => {
        serve(() => jsonResponse({ ...NJ_ALIAS_VIEWS, id }, 200, 'OK'));

        const err = await rejectionOf(
          svc.getDataset('data.nj.gov', '5it6-gc2r', createMockContext()),
        );

        expect(err.code).toBe(JsonRpcErrorCode.NotFound);
        expect(err.message).toBe('Dataset 5it6-gc2r not found on data.nj.gov.');
        expect(err.data).toMatchObject({
          reason: 'not_found',
          domain: 'data.nj.gov',
          dataset_id: '5it6-gc2r',
        });
        expect(sodaCalls()).toHaveLength(1);
        // Empty US 200 consults EU before concluding the ID is not indexed.
        expect(discoveryCalls()).toHaveLength(2);
      },
    );

    it('an off-host redirect whose record names another four-by-four stays unknown_domain on the first attempt (characterization)', async () => {
      fetchSpy.mockImplementation(() =>
        Promise.resolve(
          redirectedResponse(
            jsonResponse({ id: 'abcd-1234', name: 'Another dataset', columns: [] }, 200, 'OK'),
            'https://data.sf.gov/api/views/wg3w-h783.json',
          ),
        ),
      );

      const err = await rejectionOf(
        svc.getDataset('data.sfgov.org', 'wg3w-h783', createMockContext()),
      );

      expect(err.code).toBe(JsonRpcErrorCode.NotFound);
      expect(err.data).toMatchObject({
        reason: 'unknown_domain',
        host: 'data.sfgov.org',
        redirectedTo: 'data.sf.gov',
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('a same-host redirect whose record names another four-by-four is accepted, as an answer from the host itself (characterization)', async () => {
      fetchSpy.mockImplementation(() =>
        Promise.resolve(
          redirectedResponse(
            jsonResponse(NJ_ALIAS_VIEWS, 200, 'OK'),
            'https://data.nj.gov/api/views/t6tk-mr48.json',
          ),
        ),
      );

      const meta = await svc.getDataset('data.nj.gov', '5it6-gc2r', createMockContext());

      expect(meta).toMatchObject({ datasetId: '5it6-gc2r', canonicalDatasetId: 't6tk-mr48' });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('is accepted on a retried attempt after a transient 503', async () => {
      let views = 0;
      serve(() =>
        ++views === 1
          ? jsonResponse({ message: 'upstream unavailable' }, 503, 'Service Unavailable')
          : jsonResponse(NJ_ALIAS_VIEWS, 200, 'OK'),
      );

      vi.useFakeTimers();
      const settled = svc
        .getDataset('data.nj.gov', '5it6-gc2r', createMockContext())
        .catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(await settled).toMatchObject({
        datasetId: '5it6-gc2r',
        canonicalDatasetId: 't6tk-mr48',
      });
      expect(sodaCalls()).toHaveLength(2);
      expect(discoveryCalls()).toHaveLength(0);
    });

    it('is accepted on the keyless repeat after the app token is rejected', async () => {
      mockGetServerConfig.mockReturnValue({ appToken: 'tok', defaultDomain: 'data.seattle.gov' });
      // Fresh instance so the shared one keeps its token enabled.
      const fresh = new SocrataService();
      let views = 0;
      serve(() =>
        ++views === 1
          ? jsonResponse(
              { code: 'permission_denied', error: true, message: 'Invalid app_token specified' },
              403,
              'Forbidden',
            )
          : jsonResponse(NJ_ALIAS_VIEWS, 200, 'OK'),
      );

      const meta = await fresh.getDataset('data.nj.gov', '5it6-gc2r', createMockContext());

      expect(meta).toMatchObject({ datasetId: '5it6-gc2r', canonicalDatasetId: 't6tk-mr48' });
      expect(sodaCalls()).toHaveLength(2);
      expect(discoveryCalls()).toHaveLength(0);
    });
  });

  describe('a 403 from a gateway instead of the SODA API (#39)', () => {
    it.each(['select', 'where', 'search', 'group', 'having', 'order'] as const)(
      'diagnoses a gateway rejection of %s with one bare control (#45)',
      async (clause) => {
        fetchSpy.mockImplementation((input) => {
          const url = new URL(String(input));
          if (url.origin === DISCOVERY_ORIGIN)
            return Promise.resolve(discoveryIdsResponse('data.cityofnewyork.us'));
          return Promise.resolve(
            url.search === '?%24limit=1' ? jsonResponse([], 200, 'OK') : gateway403(),
          );
        });
        const err = await rejectionOf(
          svc.queryDataset(
            {
              domain: 'data.cityofnewyork.us',
              datasetId: 'erm2-nwe9',
              [clause]: 'x',
              limit: 5,
              offset: 10,
            },
            createMockContext(),
          ),
        );
        expect(err.data?.reason).toBe('query_rejected');
        expect(err.message).toContain('query text');
        expect(fetchSpy).toHaveBeenCalledTimes(3);
        expect(new URL(String(fetchSpy.mock.calls[2]![0])).searchParams.toString()).toBe(
          '%24limit=1',
        );
      },
    );

    it.each([403, 429, 500, 200])(
      'preserves unknown_domain after an inconclusive/refused diagnostic HTTP %s (#45)',
      async (status) => {
        fetchSpy.mockImplementation((input) => {
          const url = new URL(String(input));
          if (url.origin === DISCOVERY_ORIGIN)
            return Promise.resolve(discoveryIdsResponse('data.cityofnewyork.us'));
          return Promise.resolve(
            url.search === '?%24limit=1'
              ? jsonResponse({ not: 'rows' }, status, 'Control')
              : gateway403(),
          );
        });
        const err = await rejectionOf(
          svc.queryDataset(
            { domain: 'data.cityofnewyork.us', datasetId: 'erm2-nwe9', select: 'x' },
            createMockContext(),
          ),
        );
        expect(err.data?.reason).toBe('unknown_domain');
        expect(err.cause).toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          data: { reason: 'not_found', status: 403, host: 'data.cityofnewyork.us' },
          message:
            'data.cityofnewyork.us refused the request with HTTP 403 and a gateway page instead of a Socrata error.',
        });
        expect(fetchSpy).toHaveBeenCalledTimes(3);
      },
    );

    it.each(['discovery', 'diagnostic'])(
      'propagates caller cancellation during %s (#45)',
      async (seam) => {
        const controller = new AbortController();
        const cancellation = new DOMException('Caller cancelled the query', 'AbortError');
        fetchSpy.mockImplementation((input) => {
          const url = new URL(String(input));
          if (
            (seam === 'discovery' && url.origin === DISCOVERY_ORIGIN) ||
            (seam === 'diagnostic' && url.search === '?%24limit=1')
          ) {
            controller.abort(cancellation);
            return Promise.reject(cancellation);
          }
          return Promise.resolve(
            url.origin === DISCOVERY_ORIGIN
              ? discoveryIdsResponse('data.cityofnewyork.us')
              : gateway403(),
          );
        });
        await expect(
          svc.queryDataset(
            { domain: 'data.cityofnewyork.us', datasetId: 'erm2-nwe9', select: 'x' },
            createMockContext({ signal: controller.signal }),
          ),
        ).rejects.toBe(cancellation);
        expect(fetchSpy).toHaveBeenCalledTimes(seam === 'discovery' ? 2 : 3);
      },
    );

    it.each(['discovery', 'diagnostic'] as const)(
      'preserves cancellation when %s returns refused headers (#45)',
      async (seam) => {
        const controller = new AbortController();
        const cancellation = new DOMException('Caller cancelled at response headers', 'AbortError');
        fetchSpy.mockImplementation((input) => {
          const url = new URL(String(input));
          if (
            (seam === 'discovery' && url.origin === DISCOVERY_ORIGIN) ||
            (seam === 'diagnostic' && url.search === '?%24limit=1')
          ) {
            controller.abort(cancellation);
            return Promise.resolve(gateway403());
          }
          return Promise.resolve(
            url.origin === DISCOVERY_ORIGIN
              ? discoveryIdsResponse('data.cityofnewyork.us')
              : gateway403(),
          );
        });
        await expect(
          svc.queryDataset(
            { domain: 'data.cityofnewyork.us', datasetId: 'erm2-nwe9', select: 'x' },
            createMockContext({ signal: controller.signal }),
          ),
        ).rejects.toBe(cancellation);
        expect(fetchSpy).toHaveBeenCalledTimes(seam === 'discovery' ? 2 : 3);
      },
    );

    it('bounds a stalled diagnostic without retrying (#45)', async () => {
      vi.useFakeTimers();
      fetchSpy.mockImplementation((input, init) => {
        const url = new URL(String(input));
        if (url.origin === DISCOVERY_ORIGIN)
          return Promise.resolve(discoveryIdsResponse('data.cityofnewyork.us'));
        if (url.search === '?%24limit=1')
          return new Promise((_resolve, reject) =>
            init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), {
              once: true,
            }),
          );
        return Promise.resolve(gateway403());
      });
      const pending = rejectionOf(
        svc.queryDataset(
          { domain: 'data.cityofnewyork.us', datasetId: 'erm2-nwe9', select: 'x' },
          createMockContext(),
        ),
      );
      await vi.advanceTimersByTimeAsync(2500);
      const err = await pending;
      expect(err.data?.reason).toBe('unknown_domain');
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    });
    it('characterizes a refused bare row request with offset as unknown_domain', async () => {
      route('data.cityofberkeley.info');
      const err = await rejectionOf(
        svc.queryDataset(
          { domain: 'data.cityofberkeley.info', datasetId: 'zzzz-9999', limit: 1, offset: 2 },
          createMockContext(),
        ),
      );
      expect(err.data?.reason).toBe('unknown_domain');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
    /** SODA answers the gateway 403; Discovery places the ID on `holder` (nowhere when omitted). */
    function route(holder?: string) {
      fetchSpy.mockImplementation((input) =>
        Promise.resolve(
          DISCOVERY_ORIGINS.has(originOf(input))
            ? discoveryIdsResponse(holder, 'zzzz-9999')
            : gateway403(),
        ),
      );
    }

    it('is a dataset not_found on the first attempt when Discovery does not know the ID (live: Berkeley bogus IDs)', async () => {
      route();

      const err = await rejectionOf(
        svc.getDataset('data.cityofberkeley.info', 'zzzz-9999', createMockContext()),
      );

      expect(err.code).toBe(JsonRpcErrorCode.NotFound);
      expect(err.data).toMatchObject({
        reason: 'not_found',
        domain: 'data.cityofberkeley.info',
        dataset_id: 'zzzz-9999',
        status: 403,
      });
      expect(err.message).toContain('Dataset zzzz-9999 not found on data.cityofberkeley.info');
      expect(err.message).toContain('HTTP 403');
      expect(JSON.stringify(err.data)).not.toContain('Web Page Blocked');
      expect(sodaCalls()).toHaveLength(1);
    });

    it('names the portal holding the ID when Discovery places it elsewhere', async () => {
      route('data.cityofnewyork.us');

      const err = await rejectionOf(
        svc.queryDataset(
          { domain: 'data.cityofberkeley.info', datasetId: 'zzzz-9999' },
          createMockContext(),
        ),
      );

      expect(err.data).toMatchObject({
        reason: 'not_found',
        found_on_domain: 'data.cityofnewyork.us',
      });
      expect(sodaCalls()).toHaveLength(1);
    });

    it('is unknown_domain when Discovery lists the ID on the refusing host itself', async () => {
      route('data.cityofberkeley.info');

      const err = await rejectionOf(
        svc.getDataset('data.cityofberkeley.info', 'zzzz-9999', createMockContext()),
      );

      expect(err.code).toBe(JsonRpcErrorCode.NotFound);
      expect(err.data).toMatchObject({
        reason: 'unknown_domain',
        host: 'data.cityofberkeley.info',
      });
      expect(err.message).toContain('HTTP 403');
      expect(sodaCalls()).toHaveLength(1);
    });
  });

  it('a JSON 404 that is not a SODA error body is unknown_domain (live: catalog.data.gov)', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(jsonResponse({ detail: {}, message: 'Not Found' }, 404, 'Not Found')),
    );

    const err = await rejectionOf(
      svc.getDataset('catalog.data.gov', 'zzzz-9999', createMockContext()),
    );

    expect(err.data).toMatchObject({ reason: 'unknown_domain', host: 'catalog.data.gov' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

/**
 * A `fetch` that never answers on its own: it settles only when its signal
 * aborts, rejecting with the signal's reason, as a hung upstream does once the
 * request is cut.
 */
function hangUntilAborted(_input: unknown, init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) return;
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

/** A `fetch` that answers with `make()` after `delayMs` unless its signal aborts first. */
function answerAfter(delayMs: number, make: () => Response) {
  return (_input: unknown, init?: RequestInit): Promise<Response> =>
    new Promise((resolve, reject) => {
      const signal = init?.signal;
      const timer = setTimeout(() => resolve(make()), delayMs);
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(signal.reason);
        },
        { once: true },
      );
    });
}

/** Follow a call under fake timers: `state.settled` flips when it settles; `outcome` holds its value or error. */
function track(promise: Promise<unknown>) {
  const state = { settled: false };
  const outcome = promise.then(
    (value: unknown) => {
      state.settled = true;
      return { value, error: undefined as unknown };
    },
    (error: unknown) => {
      state.settled = true;
      return { value: undefined as unknown, error };
    },
  );
  return { state, outcome };
}

describe('SocrataService per-call deadline (#59)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  beforeEach(() => {
    vi.useFakeTimers();
    resetPortalCountCache();
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.useRealTimers();
    resetPortalCountCache();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  type Ctx = ReturnType<typeof createMockContext>;

  const page = { domain: 'data.cityofnewyork.us', datasetId: 'erm2-nwe9', limit: 2 };
  const limits = () =>
    fetchSpy.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('$limit'));

  it('keeps an ordered peek at its served limit even if downloading its body takes 20 s', async () => {
    const response = Response.json([]);
    const body = Promise.withResolvers<string>();
    vi.spyOn(response, 'text').mockReturnValue(body.promise);
    fetchSpy.mockResolvedValueOnce(response).mockImplementation(hangUntilAborted);
    const pending = svc.queryDataset({ ...page, order: 'bbl' }, createMockContext());
    await vi.advanceTimersByTimeAsync(20_000);
    body.resolve('[{"bbl":"1"}]');
    expect(await pending).toMatchObject({
      rows: [{ bbl: '1' }],
      assembledQuery: '$order=bbl $limit=2',
    });
    expect(limits()).toEqual(['2']);
  });

  it.each([
    { order: 'bbl' },
    { group: 'bbl', select: 'bbl, count(*) as n', having: 'n > 1' },
    { select: '  DiStInCt\nbbl' },
    { select: 'distinct(bbl)' },
  ])('widens only after waiting for headers, preserving all other clauses: %o', async (clauses) => {
    fetchSpy
      .mockImplementationOnce(hangUntilAborted)
      .mockResolvedValueOnce(Response.json([{ bbl: '1' }, { bbl: '2' }, { bbl: '3' }]));
    const pending = svc.queryDataset(
      { ...page, ...clauses, offset: 7, where: 'bbl IS NOT NULL', search: 'heat' },
      createMockContext(),
    );
    await vi.advanceTimersByTimeAsync(4_999);
    expect(limits()).toEqual(['2']);
    await vi.advanceTimersByTimeAsync(1);
    expect(limits()).toEqual(['2', '5000']);
    const urls = fetchSpy.mock.calls.map(([url]) => String(url));
    expect(urls[1]).toBe(urls[0]?.replace('limit=2', 'limit=5000'));
    expect(await pending).toMatchObject({ rows: [{ bbl: '1' }, { bbl: '2' }], totalCount: 10 });
    expect(fetchSpy.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it.each([
    { order: 'bbl', limit: 5000 },
    { select: 'distinct_count' },
    { select: "'distinct bbl' as label" },
    { where: 'bbl IS NOT NULL' },
  ])('never widens a full-size or ordinary unordered read: %o', async (opts) => {
    fetchSpy.mockImplementation(answerAfter(10_000, () => Response.json([])));
    const pending = svc.queryDataset({ ...page, ...opts }, createMockContext());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await pending).toMatchObject({ rows: [] });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    [0, 0, undefined],
    [0, 7, 5],
    [1, 7, 8],
    [2, 7, 9],
    [5000, 7, 6000],
  ] as const)(
    'counts a wider read of %i at offset %i before slicing',
    async (length, offset, total) => {
      fetchSpy
        .mockImplementationOnce(hangUntilAborted)
        .mockResolvedValueOnce(Response.json(Array.from({ length }, () => ({ bbl: '1' }))))
        .mockResolvedValueOnce(Response.json([{ n: length ? '6000' : '5' }]));
      const pending = svc.queryDataset({ ...page, order: 'bbl', offset }, createMockContext());
      await vi.advanceTimersByTimeAsync(50_000);
      const result = await pending;
      expect(result.totalCount).toBe(total);
      expect(result.rowCount).toBe(Math.min(2, length));
      expect(limits()).toEqual(total === 5 || total === 6000 ? ['2', '5000', null] : ['2', '5000']);
    },
  );

  it.each([
    () => new Response('busy', { status: 503 }),
    () => Response.json({ message: 'slow down' }, { status: 429 }),
    () => Response.json({}),
    () => Response.json([{}], { headers: { 'X-SODA2-Fields': '[]' } }),
    () => Response.json([null]),
    () => Response.json([['not a row']]),
    () => Response.json([{ bbl: '1' }, 2]),
  ])('keeps a slow success after a failed wider read (%#)', async (failure) => {
    fetchSpy
      .mockImplementationOnce(answerAfter(49_999, () => Response.json([{ bbl: '1' }])))
      .mockResolvedValueOnce(failure());
    const pending = svc.queryDataset({ ...page, order: 'bbl' }, createMockContext());
    await vi.advanceTimersByTimeAsync(49_999);
    expect(await pending).toMatchObject({ rows: [{ bbl: '1' }] });
    expect(limits()).toEqual(['2', '5000']);
  });

  it('aborts the wider read when the original wins', async () => {
    fetchSpy
      .mockImplementationOnce(answerAfter(8_000, () => Response.json([])))
      .mockImplementation(hangUntilAborted);
    const pending = svc.queryDataset({ ...page, order: 'bbl' }, createMockContext());
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await pending).toMatchObject({ rows: [] });
    expect(fetchSpy.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  });

  it('cancels both reads on caller abort', async () => {
    const controller = new AbortController();
    fetchSpy.mockImplementation(hangUntilAborted);
    const { outcome } = track(
      svc.queryDataset({ ...page, order: 'bbl' }, createMockContext({ signal: controller.signal })),
    );
    await vi.advanceTimersByTimeAsync(6_000);
    controller.abort();
    expect((await outcome).error).toBe(controller.signal.reason);
    expect(limits()).toEqual(['2', '5000']);
    for (const [, init] of fetchSpy.mock.calls) expect(init?.signal?.aborted).toBe(true);
  });

  /** Each entry point that reaches an upstream: its first host, and the requests a hung upstream sees. */
  const entryPoints: ReadonlyArray<[string, string, number, (ctx: Ctx) => Promise<unknown>]> = [
    [
      'getDataset',
      'data.cityofnewyork.us',
      1,
      (ctx) => svc.getDataset('data.cityofnewyork.us', 'erm2-nwe9', ctx),
    ],
    [
      'queryDataset',
      'data.cityofnewyork.us',
      2,
      (ctx) =>
        svc.queryDataset(
          { domain: 'data.cityofnewyork.us', datasetId: 'erm2-nwe9', order: 'borough' },
          ctx,
        ),
    ],
    ['findDatasets', 'api.us.socrata.com', 1, (ctx) => svc.findDatasets({ query: 'crime' }, ctx)],
    // The count refresh asks in chunks of 8; the first chunk never answers.
    ['listPortals', 'api.us.socrata.com', 8, (ctx) => svc.listPortals(ctx)],
    [
      'fetchStagingRows',
      'data.cityofnewyork.us',
      1,
      (ctx) =>
        svc.fetchStagingRows(
          { domain: 'data.cityofnewyork.us', datasetId: 'erm2-nwe9', order: 'borough' },
          50_000,
          ctx,
        ),
    ],
  ];

  // listPortals degrades at the deadline instead of failing (#31): tested on its own below.
  it.each(entryPoints.filter(([name]) => name !== 'listPortals'))(
    '%s fails with Timeout retry_deadline_exceeded at 50 s when the upstream never answers',
    async (_name, host, requests, call) => {
      fetchSpy.mockImplementation(hangUntilAborted);

      const { state, outcome } = track(call(createMockContext()));
      await vi.advanceTimersByTimeAsync(49_999);
      expect(state.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      const { error } = await outcome;
      expect(error).toBeInstanceOf(McpError);
      expect((error as McpError).code).toBe(JsonRpcErrorCode.Timeout);
      expect((error as McpError).message).toBe(
        `The request to ${host} did not complete within this call's 50-second time limit.`,
      );
      expect((error as McpError).data).toEqual({
        reason: 'retry_deadline_exceeded',
        host,
        deadlineMs: 50_000,
        retryable: true,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(requests);
    },
  );

  it.each(entryPoints)(
    '%s keeps a caller abort in flight a cancellation, not a timeout',
    async (_name, _host, _requests, call) => {
      const controller = new AbortController();
      const cancellation = new DOMException('Caller cancelled the request', 'AbortError');
      fetchSpy.mockImplementation((input, init) => {
        controller.abort(cancellation);
        return hangUntilAborted(input, init);
      });

      const { outcome } = track(call(createMockContext({ signal: controller.signal })));
      await vi.advanceTimersByTimeAsync(0);

      expect((await outcome).error).toBe(cancellation);
    },
  );

  /** A Discovery count answer for every portal: 42 datasets each. */
  const countOf42 = () => Promise.resolve(jsonResponse({ resultSetSize: 42 }, 200, 'OK'));

  it('listPortals serves the catalog with null counts when the deadline cuts the refresh, and leaves the counts due (#31, #59)', async () => {
    fetchSpy.mockImplementation(hangUntilAborted);

    const { state, outcome } = track(svc.listPortals(createMockContext()));
    await vi.advanceTimersByTimeAsync(49_999);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(state.settled).toBe(true);
    const { value, error } = await outcome;
    expect(error).toBeUndefined();
    const portals = value as { domain: string; datasetCount: number | null }[];
    expect(portals).toHaveLength(KNOWN_PORTAL_COUNT);
    expect(portals.every((p) => p.datasetCount === null)).toBe(true);
    // Only the first chunk of 8 was asked; nothing is sent once the deadline has passed.
    expect(fetchSpy).toHaveBeenCalledTimes(8);

    // The cut refresh did not mark the cache fresh: the next call counts every portal.
    fetchSpy.mockReset();
    fetchSpy.mockImplementation(countOf42);
    const next = await svc.listPortals(createMockContext());
    expect(fetchSpy).toHaveBeenCalledTimes(KNOWN_PORTAL_COUNT);
    expect(next.every((p) => p.datasetCount === 42)).toBe(true);
  });

  it('listPortals keeps the counts that resolved before the deadline cut the refresh (#59)', async () => {
    let asked = 0;
    // The first chunk of 8 answers at once; every later request hangs.
    fetchSpy.mockImplementation((input, init) =>
      asked++ < 8 ? countOf42() : hangUntilAborted(input, init),
    );

    const { outcome } = track(svc.listPortals(createMockContext()));
    await vi.advanceTimersByTimeAsync(50_000);

    const { value, error } = await outcome;
    expect(error).toBeUndefined();
    const counts = (value as { datasetCount: number | null }[]).map((p) => p.datasetCount);
    expect(counts.slice(0, 8)).toEqual(Array(8).fill(42));
    expect(counts.slice(8).every((c) => c === null)).toBe(true);
    // Chunks one and two were asked; the rest were not sent after the deadline.
    expect(fetchSpy).toHaveBeenCalledTimes(16);
  });

  it('stops a 5xx retry ladder at the deadline instead of running it out', async () => {
    // Every attempt answers 503 after 20 s: four attempts would run past 80 s;
    // the third starts near 41 s and is cut at 50 s.
    fetchSpy.mockImplementation(
      answerAfter(20_000, () => new Response('busy', { status: 503, statusText: 'Busy' })),
    );

    const { state, outcome } = track(
      svc.getDataset('data.cdc.gov', 'bi63-dtpu', createMockContext()),
    );
    await vi.advanceTimersByTimeAsync(49_999);
    expect(state.settled).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);

    const { error } = await outcome;
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded', host: 'data.cdc.gov' },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('reports the 429, not the deadline, when the attempt the deadline cut followed a rate limit', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        jsonResponse({ message: 'Slow down' }, 429, 'Too Many Requests', { 'Retry-After': '1' }),
      )
      .mockImplementation(hangUntilAborted);

    const { outcome } = track(
      svc.queryDataset(
        { domain: 'data.cdc.gov', datasetId: 'bi63-dtpu', order: 'year' },
        createMockContext(),
      ),
    );
    await vi.advanceTimersByTimeAsync(50_000);

    const { error } = await outcome;
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { reason: 'rate_limited', retryAfter: 1 },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('bounds the Discovery ID lookup by what is left of the deadline, not its own 2.5 s', async () => {
    fetchSpy.mockImplementation((input, init) =>
      originOf(input) === DISCOVERY_ORIGIN
        ? hangUntilAborted(input, init)
        : answerAfter(49_000, () =>
            jsonResponse(
              { code: 'not_found', error: true, message: 'Not found' },
              404,
              'Not Found',
            ),
          )(input, init),
    );

    const { state, outcome } = track(
      svc.getDataset('data.seattle.gov', 'erm2-nwe9', createMockContext()),
    );
    await vi.advanceTimersByTimeAsync(49_999);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const { error } = await outcome;
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: 'Dataset erm2-nwe9 not found on data.seattle.gov.',
      data: { reason: 'not_found', dataset_id: 'erm2-nwe9' },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('bounds the gateway diagnostic by what is left of the deadline, not its own 2.5 s', async () => {
    fetchSpy.mockImplementation((input, init) => {
      const url = new URL(String(input));
      if (url.origin === DISCOVERY_ORIGIN)
        return Promise.resolve(discoveryIdsResponse('data.cityofnewyork.us'));
      if (url.search === '?%24limit=1') return hangUntilAborted(input, init);
      return answerAfter(48_000, gateway403)(input, init);
    });

    const { state, outcome } = track(
      svc.queryDataset(
        { domain: 'data.cityofnewyork.us', datasetId: 'erm2-nwe9', select: 'x' },
        createMockContext(),
      ),
    );
    await vi.advanceTimersByTimeAsync(49_999);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const { error } = await outcome;
    expect(error).toMatchObject({ data: { reason: 'unknown_domain' } });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('shares one deadline across the requests of a call, and starts a fresh one per call', async () => {
    const ctx = createMockContext();
    fetchSpy
      .mockImplementationOnce(answerAfter(30_000, () => jsonResponse([{ a: '1' }], 200, 'OK')))
      .mockImplementation(hangUntilAborted);

    // One row under limit 2: no recount, so the query is one request taking 30 s.
    const query = track(
      svc.queryDataset({ domain: 'data.cdc.gov', datasetId: 'bi63-dtpu', limit: 2 }, ctx),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await query.outcome).value).toMatchObject({ rowCount: 1 });

    // Staging gets the 20 s the query left.
    const staging = track(
      svc.fetchStagingRows({ domain: 'data.cdc.gov', datasetId: 'bi63-dtpu' }, 50_000, ctx),
    );
    await vi.advanceTimersByTimeAsync(19_999);
    expect(staging.state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await staging.outcome).error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded' },
    });

    // Past the deadline, the same call sends nothing more.
    const late = await rejectionOf(
      svc.fetchStagingRows({ domain: 'data.cdc.gov', datasetId: 'bi63-dtpu' }, 50_000, ctx),
    );
    expect(late.data).toMatchObject({ reason: 'retry_deadline_exceeded' });
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // A new call has its own 50 s.
    const fresh = track(svc.getDataset('data.cdc.gov', 'bi63-dtpu', createMockContext()));
    await vi.advanceTimersByTimeAsync(49_999);
    expect(fresh.state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await fresh.outcome).error).toMatchObject({
      data: { reason: 'retry_deadline_exceeded' },
    });
  });
});

describe('European Discovery catalog fallback and Discovery 404 gate (#90)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  const svc = new SocrataService();

  /** Live capture from api.eu.socrata.com/api/catalog/v1?domains=opendata.rdw.nl&search_context=opendata.rdw.nl&limit=1. */
  const RDW_EU_DISCOVERY_BODY = {
    results: [
      {
        resource: {
          name: 'Open Data RDW: Gekentekende_voertuigen',
          id: 'm9d7-ebf2',
          parent_fxf: [],
          description: '',
          type: 'dataset',
          data_updated_at: '2026-12-28T07:30:58.000Z',
          page_views: { page_views_total: 1954883 },
          columns_field_name: ['kenteken', 'voertuigsoort', 'merk'],
        },
        classification: {
          domain_category: 'Voertuigen',
          domain_tags: ['kenteken'],
        },
        metadata: {
          domain: 'opendata.rdw.nl',
          license: 'Public Domain',
        },
      },
    ],
    resultSetSize: 212,
    timings: { serviceMillis: 17, searchMillis: [6, 4] },
    warnings: [],
  };

  /** Live capture from api.eu.socrata.com/api/catalog/v1?ids=m9d7-ebf2&limit=1. */
  const RDW_EU_IDS_BODY = {
    results: RDW_EU_DISCOVERY_BODY.results,
    resultSetSize: 1,
    timings: { serviceMillis: 18, searchMillis: [2, 4] },
    warnings: [],
  };

  /** Live capture from api.us.socrata.com/api/catalog/v1?ids=m9d7-ebf2&limit=1 (and zzzz-9999). */
  const EMPTY_DISCOVERY_BODY = {
    results: [],
    resultSetSize: 0,
    timings: { serviceMillis: 32, searchMillis: [5, 5] },
    warnings: [],
  };

  beforeEach(() => {
    mockGetServerConfig.mockReturnValue({ defaultDomain: 'data.seattle.gov' });
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  describe('Discovery 404 gate and EU host classification', () => {
    it.each([
      ['generic JSON 404', () => jsonResponse({ error: 'Not found' }, 404, 'Not Found')],
      ['HTML 404', () => htmlResponse(404, 'Not Found')],
      [
        'partial-prefix 404',
        () => jsonResponse({ error: 'Domain not foundish' }, 404, 'Not Found'),
      ],
    ])(
      'keeps Discovery %s as plain NotFound without unknown_domain and never retries EU',
      async (_label, make) => {
        fetchSpy.mockImplementation(() => Promise.resolve(make()));

        const err = await rejectionOf(
          svc.findDatasets({ domain: 'opendata.rdw.nl', query: 'voertuigen' }, createMockContext()),
        );

        expect(err.code).toBe(JsonRpcErrorCode.NotFound);
        expect((err.data as Record<string, unknown>).reason).toBeUndefined();
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(originOf(fetchSpy.mock.calls[0]?.[0])).toBe(DISCOVERY_ORIGIN);
      },
    );

    it.each([
      ['with colon', 'Domain not found: opendata.rdw.nl'],
      ['bare phrase', 'Domain not found'],
      ['followed by space', 'Domain not found in catalog'],
    ])('triggers EU fallback when US 404 detail matches Domain not found (%s)', async (_l, msg) => {
      fetchSpy.mockImplementation((input) =>
        Promise.resolve(
          originOf(input) === DISCOVERY_ORIGIN
            ? jsonResponse({ error: msg }, 404, 'Not Found')
            : jsonResponse(RDW_EU_DISCOVERY_BODY, 200, 'OK'),
        ),
      );

      const { results, totalCount } = await svc.findDatasets(
        { domain: 'opendata.rdw.nl', limit: 1 },
        createMockContext(),
      );

      expect(totalCount).toBe(212);
      expect(results[0]?.datasetId).toBe('m9d7-ebf2');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('keeps ENOTFOUND on api.eu.socrata.com transient (retried, never unknown_domain)', async () => {
      vi.useFakeTimers();
      fetchSpy.mockImplementation((input) =>
        originOf(input) === DISCOVERY_ORIGIN
          ? Promise.resolve(
              jsonResponse({ error: 'Domain not found: opendata.rdw.nl' }, 404, 'Not Found'),
            )
          : Promise.reject(bunFetchError('ENOTFOUND', 'api.eu.socrata.com')),
      );

      const settled = svc.findDatasets({ domain: 'opendata.rdw.nl' }, createMockContext()).then(
        () => new Error('expected rejection'),
        (err: unknown) => err,
      );
      await vi.advanceTimersByTimeAsync(30_000);
      const err = await settled;

      expect(err).not.toMatchObject({ data: { reason: 'unknown_domain' } });
      const euCalls = fetchSpy.mock.calls.filter((c) => originOf(c[0]) === EU_DISCOVERY_ORIGIN);
      expect(euCalls).toHaveLength(4);
    });

    it('keeps a gateway 403 on api.eu.socrata.com as Forbidden rather than dataset not_found', async () => {
      fetchSpy.mockImplementation((input) =>
        Promise.resolve(
          originOf(input) === DISCOVERY_ORIGIN
            ? jsonResponse({ error: 'Domain not found: opendata.rdw.nl' }, 404, 'Not Found')
            : gateway403(),
        ),
      );

      const err = await rejectionOf(
        svc.findDatasets({ domain: 'opendata.rdw.nl' }, createMockContext()),
      );

      expect(err.code).toBe(JsonRpcErrorCode.Forbidden);
      expect((err.data as Record<string, unknown>).reason).toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('portal category lookup on empty scoped searches (#104)', () => {
    const opts = { domain: 'data.cityofnewyork.us', categories: ['Missing'] };
    const facets = [
      { domain_category: 'Health', count: 76 },
      { domain_category: '', count: 4 },
    ];

    it.each([
      [['health'], false],
      [['Health', 'HEALTH'], false],
      [[' Health '], true],
      [['Health', 'Missing'], true],
    ] as const)(
      'compares submitted names case-insensitively without trimming %j',
      async (categories, show) => {
        fetchSpy
          .mockResolvedValueOnce(Response.json(EMPTY_DISCOVERY_BODY))
          .mockResolvedValueOnce(Response.json({ results: facets }));
        const found = await svc.findDatasets(
          { ...opts, categories: [...categories] },
          createMockContext(),
        );
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(found.portalCategories).toEqual(show ? facets : undefined);
      },
    );

    it.each([
      { categories: [] },
      { categories: [' ', ''] },
      { categories: ['Health'], offset: 100 },
    ])('skips blank filters and past-end pages (%j)', async (args) => {
      fetchSpy.mockResolvedValueOnce(
        Response.json({ results: [], resultSetSize: 'offset' in args ? 76 : 0 }),
      );
      await svc.findDatasets({ ...opts, ...args }, createMockContext());
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['no categories', () => Response.json({ results: [] })],
      ['invalid body', () => new Response('invalid JSON')],
      ['missing results', () => Response.json({})],
      ['missing name', () => Response.json({ results: [...facets, { count: 5 }] })],
      ['negative count', () => Response.json({ results: [{ domain_category: 'A', count: -2 }] })],
      [
        'fractional count',
        () => Response.json({ results: [{ domain_category: 'A', count: 1.5 }] }),
      ],
      ['null count', () => Response.json({ results: [{ domain_category: 'A', count: null }] })],
      [
        'off-host redirect',
        () => redirectedResponse(Response.json({ results: facets }), 'https://example.com/x'),
      ],
      ['unavailable', () => new Response('busy', { status: 503 })],
      [
        'network failure',
        () => {
          throw new TypeError('offline');
        },
      ],
    ] as const)('keeps the empty result without retry on %s', async (_name, response) => {
      fetchSpy
        .mockResolvedValueOnce(Response.json(EMPTY_DISCOVERY_BODY))
        .mockImplementationOnce(async () => response());
      expect(await svc.findDatasets(opts, createMockContext())).toEqual({
        results: [],
        totalCount: 0,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it.each([
      [0, 2500],
      [49000, 1000],
    ])('caps the lookup after %i ms of search at %i ms', async (elapsed, budget) => {
      vi.useFakeTimers();
      fetchSpy
        .mockImplementationOnce(answerAfter(elapsed, () => Response.json(EMPTY_DISCOVERY_BODY)))
        .mockImplementationOnce(hangUntilAborted);
      const { state, outcome } = track(svc.findDatasets(opts, createMockContext()));
      await vi.advanceTimersByTimeAsync(elapsed + budget - 1);
      expect(state.settled).toBe(false);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(state.settled).toBe(true);
      expect((await outcome).value).toEqual({ results: [], totalCount: 0 });
      expect(fetchSpy.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    });

    it('propagates cancellation in the category request', async () => {
      const controller = new AbortController();
      fetchSpy
        .mockResolvedValueOnce(Response.json(EMPTY_DISCOVERY_BODY))
        .mockImplementationOnce(async () => {
          controller.abort(new Error('caller stopped'));
          return Response.json({ results: facets });
        });
      await expect(
        svc.findDatasets(opts, createMockContext({ signal: controller.signal })),
      ).rejects.toThrow('caller stopped');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it.each(['any', 'community', 'official'] as const)(
      'keeps %s across EU fallback and sends only the portal scope to EU facets',
      async (provenance) => {
        fetchSpy
          .mockResolvedValueOnce(
            Response.json({ error: 'Domain not found: opendata.rdw.nl' }, { status: 404 }),
          )
          .mockResolvedValueOnce(Response.json(EMPTY_DISCOVERY_BODY))
          .mockResolvedValueOnce(Response.json({ results: facets }));
        const found = await svc.findDatasets(
          {
            ...opts,
            domain: 'https://OPENDATA.RDW.NL/',
            only: 'datasets',
            order: 'created_at',
            provenance,
          },
          createMockContext(),
        );
        expect(found.portalCategories).toEqual(facets);
        const urls = fetchSpy.mock.calls.map(([input]) => new URL(String(input)));
        expect(urls.map((url) => url.origin)).toEqual([
          DISCOVERY_ORIGIN,
          EU_DISCOVERY_ORIGIN,
          EU_DISCOVERY_ORIGIN,
        ]);
        expect(urls[0]?.search).toBe(urls[1]?.search);
        expect(urls[1]?.searchParams.get('provenance')).toBe(
          provenance === 'any' ? null : provenance,
        );
        expect(urls[2]?.href).toBe(
          'https://api.eu.socrata.com/api/catalog/v1/domain_categories?domains=opendata.rdw.nl&search_context=opendata.rdw.nl',
        );
      },
    );
  });

  describe('domain-scoped findDatasets US → EU fallback', () => {
    it('falls back to EU on US Domain not found for opendata.rdw.nl and preserves every filter param', async () => {
      fetchSpy.mockImplementation((input) =>
        Promise.resolve(
          originOf(input) === DISCOVERY_ORIGIN
            ? jsonResponse({ error: 'Domain not found: opendata.rdw.nl' }, 404, 'Not Found')
            : jsonResponse(RDW_EU_DISCOVERY_BODY, 200, 'OK'),
        ),
      );

      const { results, totalCount } = await svc.findDatasets(
        {
          domain: 'https://OPENDATA.RDW.NL/',
          query: 'voertuigen',
          categories: ['Voertuigen', 'Verkeer'],
          tags: ['kenteken', 'apk'],
          only: 'datasets',
          order: 'updated_at',
          limit: 5,
          offset: 10,
        },
        createMockContext(),
      );

      expect(totalCount).toBe(212);
      expect(results[0]).toMatchObject({
        datasetId: 'm9d7-ebf2',
        domain: 'opendata.rdw.nl',
        name: 'Open Data RDW: Gekentekende_voertuigen',
        category: 'Voertuigen',
        tags: ['kenteken'],
      });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const usUrl = new URL(String(fetchSpy.mock.calls[0]?.[0]));
      const euUrl = new URL(String(fetchSpy.mock.calls[1]?.[0]));
      expect(usUrl.origin).toBe(DISCOVERY_ORIGIN);
      expect(euUrl.origin).toBe(EU_DISCOVERY_ORIGIN);
      // Query string is preserved verbatim across US and EU.
      expect(euUrl.search).toBe(usUrl.search);
      expect(euUrl.searchParams.get('domains')).toBe('opendata.rdw.nl');
      expect(euUrl.searchParams.get('search_context')).toBe('opendata.rdw.nl');
      expect(euUrl.searchParams.getAll('categories')).toEqual(['Voertuigen', 'Verkeer']);
      expect(euUrl.searchParams.getAll('tags')).toEqual(['kenteken', 'apk']);
      expect(euUrl.searchParams.get('only')).toBe('datasets');
      expect(euUrl.searchParams.get('order')).toBe('updated_at');
      expect(euUrl.searchParams.get('limit')).toBe('5');
      expect(euUrl.searchParams.get('offset')).toBe('10');
    });

    it('preserves DISCOVERY_DOMAIN_ALIASES and search_context across EU fallback', async () => {
      fetchSpy.mockImplementation((input) =>
        Promise.resolve(
          originOf(input) === DISCOVERY_ORIGIN
            ? jsonResponse({ error: 'Domain not found: data.seattle.gov' }, 404, 'Not Found')
            : jsonResponse(EMPTY_DISCOVERY_BODY, 200, 'OK'),
        ),
      );

      await svc.findDatasets({ domain: 'data.seattle.gov', query: 'fire' }, createMockContext());

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const euParams = new URL(String(fetchSpy.mock.calls[1]?.[0])).searchParams;
      expect(euParams.get('domains')).toBe('data.seattle.gov,cos-data.seattle.gov');
      expect(euParams.get('search_context')).toBe('data.seattle.gov');
    });

    it('stops at 1 request on a US domain-scoped hit without touching EU', async () => {
      fetchSpy.mockResolvedValueOnce(
        jsonResponse(
          {
            results: [
              {
                resource: { id: 'erm2-nwe9', name: '311 Service Requests', type: 'dataset' },
                metadata: { domain: 'data.cityofnewyork.us' },
                classification: {},
              },
            ],
            resultSetSize: 1,
          },
          200,
          'OK',
        ),
      );

      const { results, totalCount } = await svc.findDatasets(
        { domain: 'data.cityofnewyork.us', query: '311' },
        createMockContext(),
      );

      expect(totalCount).toBe(1);
      expect(results[0]?.datasetId).toBe('erm2-nwe9');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(originOf(fetchSpy.mock.calls[0]?.[0])).toBe(DISCOVERY_ORIGIN);
    });

    it('queries both US and EU and returns unknown_domain when neither catalog indexes the domain', async () => {
      fetchSpy.mockImplementation(() =>
        Promise.resolve(
          jsonResponse(
            { error: 'Domain not found: not-a-socrata-portal.invalid' },
            404,
            'Not Found',
          ),
        ),
      );

      const err = await rejectionOf(
        svc.findDatasets({ domain: 'not-a-socrata-portal.invalid' }, createMockContext()),
      );

      expect(err.code).toBe(JsonRpcErrorCode.NotFound);
      expect(err.data).toMatchObject({
        reason: 'unknown_domain',
        host: 'api.eu.socrata.com',
      });
      expect(err.message).toContain('Domain not found: not-a-socrata-portal.invalid');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(originOf(fetchSpy.mock.calls[0]?.[0])).toBe(DISCOVERY_ORIGIN);
      expect(originOf(fetchSpy.mock.calls[1]?.[0])).toBe(EU_DISCOVERY_ORIGIN);
    });

    it.each([
      [
        '429',
        () =>
          jsonResponse({ error: 'Too many requests' }, 429, 'Too Many Requests', {
            'Retry-After': '0',
          }),
        JsonRpcErrorCode.RateLimited,
        'rate_limited',
      ],
      [
        '503',
        () => new Response('down', { status: 503, statusText: 'Service Unavailable' }),
        JsonRpcErrorCode.ServiceUnavailable,
        undefined,
      ],
      [
        'generic 404',
        () => jsonResponse({ error: 'Not found' }, 404, 'Not Found'),
        JsonRpcErrorCode.NotFound,
        undefined,
      ],
    ])(
      'propagates EU %s failure after US Domain not found instead of returning unknown_domain',
      async (_label, euResponse, expectedCode, expectedReason) => {
        vi.useFakeTimers();
        fetchSpy.mockImplementation((input) =>
          Promise.resolve(
            originOf(input) === DISCOVERY_ORIGIN
              ? jsonResponse({ error: 'Domain not found: opendata.rdw.nl' }, 404, 'Not Found')
              : euResponse(),
          ),
        );

        const settled = rejectionOf(
          svc.findDatasets({ domain: 'opendata.rdw.nl' }, createMockContext()),
        );
        await vi.advanceTimersByTimeAsync(30_000);
        const err = await settled;

        expect(err.code).toBe(expectedCode);
        expect((err.data as Record<string, unknown>).reason).toBe(expectedReason);
      },
    );

    it('never hits EU on a zero-match US 200 (seattle-zero-match-us capture)', async () => {
      fetchSpy.mockImplementation(() =>
        Promise.resolve(jsonResponse(EMPTY_DISCOVERY_BODY, 200, 'OK')),
      );

      const { results, totalCount } = await svc.findDatasets(
        { domain: 'data.seattle.gov', query: 'zzzxxyyynomatch12345', limit: 1 },
        createMockContext(),
      );

      expect(results).toEqual([]);
      expect(totalCount).toBe(0);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(originOf(fetchSpy.mock.calls[0]?.[0])).toBe(DISCOVERY_ORIGIN);
    });

    it('never hits EU for unscoped search, US 429, US 5xx, US timeout, or US abort', async () => {
      // Unscoped search stays US-only.
      fetchSpy.mockResolvedValueOnce(jsonResponse(EMPTY_DISCOVERY_BODY, 200, 'OK'));
      await svc.findDatasets({ query: 'rdw' }, createMockContext());
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(originOf(fetchSpy.mock.calls[0]?.[0])).toBe(DISCOVERY_ORIGIN);

      // US 429 retries US only, never EU.
      fetchSpy.mockReset();
      fetchSpy.mockImplementation(() =>
        Promise.resolve(
          jsonResponse({ error: 'Slow down' }, 429, 'Too Many Requests', { 'Retry-After': '0' }),
        ),
      );
      await rejectionOf(svc.findDatasets({ domain: 'opendata.rdw.nl' }, createMockContext()));
      expect(fetchSpy.mock.calls.every((c) => originOf(c[0]) === DISCOVERY_ORIGIN)).toBe(true);

      // US 5xx retries US only, never EU.
      vi.useFakeTimers();
      fetchSpy.mockReset();
      fetchSpy.mockImplementation(() =>
        Promise.resolve(new Response('oops', { status: 503, statusText: 'Service Unavailable' })),
      );
      const settled503 = rejectionOf(
        svc.findDatasets({ domain: 'opendata.rdw.nl' }, createMockContext()),
      );
      await vi.advanceTimersByTimeAsync(30_000);
      await settled503;
      expect(fetchSpy.mock.calls.every((c) => originOf(c[0]) === DISCOVERY_ORIGIN)).toBe(true);

      // US timeout stays US only.
      fetchSpy.mockReset();
      fetchSpy.mockImplementation(hangUntilAborted);
      const settledTimeout = rejectionOf(
        svc.findDatasets({ domain: 'opendata.rdw.nl' }, createMockContext()),
      );
      await vi.advanceTimersByTimeAsync(50_000);
      const timeoutErr = await settledTimeout;
      expect(timeoutErr.data).toMatchObject({
        reason: 'retry_deadline_exceeded',
        host: 'api.us.socrata.com',
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it.each(['us', 'eu'] as const)(
      'propagates caller abort during %s findDatasets request without extra calls',
      async (stage) => {
        const controller = new AbortController();
        const cancellation = new DOMException(`Cancelled during ${stage}`, 'AbortError');
        const abortOrigin = stage === 'us' ? DISCOVERY_ORIGIN : EU_DISCOVERY_ORIGIN;
        fetchSpy.mockImplementation((input, init) => {
          if (originOf(input) === abortOrigin) {
            controller.abort(cancellation);
            return hangUntilAborted(input, init);
          }
          return Promise.resolve(
            jsonResponse({ error: 'Domain not found: opendata.rdw.nl' }, 404, 'Not Found'),
          );
        });

        await expect(
          svc.findDatasets(
            { domain: 'opendata.rdw.nl' },
            createMockContext({ signal: controller.signal }),
          ),
        ).rejects.toBe(cancellation);
        expect(fetchSpy).toHaveBeenCalledTimes(stage === 'us' ? 1 : 2);
      },
    );

    it('shares one 50 s call deadline across US Domain not found and EU retry', async () => {
      vi.useFakeTimers();
      fetchSpy.mockImplementation((input, init) =>
        originOf(input) === DISCOVERY_ORIGIN
          ? answerAfter(40_000, () =>
              jsonResponse({ error: 'Domain not found: opendata.rdw.nl' }, 404, 'Not Found'),
            )(input, init)
          : hangUntilAborted(input, init),
      );

      const { state, outcome } = track(
        svc.findDatasets({ domain: 'opendata.rdw.nl' }, createMockContext()),
      );
      await vi.advanceTimersByTimeAsync(49_999);
      expect(state.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      const { error } = await outcome;
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'retry_deadline_exceeded', host: 'api.eu.socrata.com', deadlineMs: 50_000 },
      });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('two-stage lookupCatalogRecord (US → EU)', () => {
    const sodaNotFound = () =>
      jsonResponse(
        { code: 'not_found', error: true, message: 'Cannot find view with id m9d7-ebf2' },
        404,
        'Not Found',
      );

    it('resolves found_on_domain from EU after US returns empty 200 (m9d7-ebf2 live captures)', async () => {
      fetchSpy.mockImplementation((input) => {
        const origin = originOf(input);
        if (origin === DISCOVERY_ORIGIN)
          return Promise.resolve(jsonResponse(EMPTY_DISCOVERY_BODY, 200, 'OK'));
        if (origin === EU_DISCOVERY_ORIGIN)
          return Promise.resolve(jsonResponse(RDW_EU_IDS_BODY, 200, 'OK'));
        return Promise.resolve(sodaNotFound());
      });

      const err = await rejectionOf(
        svc.getDataset('data.seattle.gov', 'm9d7-ebf2', createMockContext()),
      );

      expect(err.code).toBe(JsonRpcErrorCode.NotFound);
      expect(err.data).toMatchObject({
        reason: 'not_found',
        domain: 'data.seattle.gov',
        dataset_id: 'm9d7-ebf2',
        found_on_domain: 'opendata.rdw.nl',
      });
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(originOf(fetchSpy.mock.calls[1]?.[0])).toBe(DISCOVERY_ORIGIN);
      expect(originOf(fetchSpy.mock.calls[2]?.[0])).toBe(EU_DISCOVERY_ORIGIN);
      expect(new URL(String(fetchSpy.mock.calls[2]?.[0])).searchParams.get('ids')).toBe(
        'm9d7-ebf2',
      );
    });

    it('resolves EU gateway 403 same-portal match to unknown_domain and query_rejected', async () => {
      fetchSpy.mockImplementation((input) => {
        const url = new URL(String(input));
        if (url.origin === DISCOVERY_ORIGIN)
          return Promise.resolve(jsonResponse(EMPTY_DISCOVERY_BODY, 200, 'OK'));
        if (url.origin === EU_DISCOVERY_ORIGIN)
          return Promise.resolve(jsonResponse(RDW_EU_IDS_BODY, 200, 'OK'));
        return Promise.resolve(
          url.search === '?%24limit=1' ? jsonResponse([], 200, 'OK') : gateway403(),
        );
      });

      const getErr = await rejectionOf(
        svc.getDataset('opendata.rdw.nl', 'm9d7-ebf2', createMockContext()),
      );
      expect(getErr.data).toMatchObject({ reason: 'unknown_domain', dataset_id: 'm9d7-ebf2' });

      const queryErr = await rejectionOf(
        svc.queryDataset(
          { domain: 'opendata.rdw.nl', datasetId: 'm9d7-ebf2', select: 'kenteken' },
          createMockContext(),
        ),
      );
      expect(queryErr.data).toMatchObject({ reason: 'query_rejected', dataset_id: 'm9d7-ebf2' });
    });

    it('resolves not_tabular asset_type and parent_dataset_ids from EU after empty US 200', async () => {
      const euMapRecord = {
        results: [
          {
            resource: { id: 'eu01-map1', name: 'EU Map', type: 'map', parent_fxf: ['m9d7-ebf2'] },
            metadata: { domain: 'opendata.rdw.nl' },
          },
        ],
        resultSetSize: 1,
      };
      fetchSpy.mockImplementation((input) => {
        const origin = originOf(input);
        if (origin === DISCOVERY_ORIGIN)
          return Promise.resolve(jsonResponse(EMPTY_DISCOVERY_BODY, 200, 'OK'));
        if (origin === EU_DISCOVERY_ORIGIN)
          return Promise.resolve(jsonResponse(euMapRecord, 200, 'OK'));
        return Promise.resolve(
          jsonResponse(
            { error: true, message: 'no row or column access to non-tabular tables' },
            403,
            'Forbidden',
          ),
        );
      });

      const err = await rejectionOf(
        svc.queryDataset(
          { domain: 'opendata.rdw.nl', datasetId: 'eu01-map1' },
          createMockContext(),
        ),
      );

      expect(err.data).toMatchObject({
        reason: 'not_tabular',
        dataset_id: 'eu01-map1',
        asset_type: 'map',
        parent_dataset_ids: ['m9d7-ebf2'],
      });
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    });

    it('resolves not_tabular asset_type and parent_dataset_ids on fieldless 200 from EU after empty US 200', async () => {
      const euChartRecord = {
        results: [
          {
            resource: {
              id: 'eu02-chrt',
              name: 'EU Chart',
              type: 'chart',
              parent_fxf: ['m9d7-ebf2'],
            },
            metadata: { domain: 'opendata.rdw.nl' },
          },
        ],
        resultSetSize: 1,
      };
      fetchSpy.mockImplementation((input) => {
        const origin = originOf(input);
        if (origin === DISCOVERY_ORIGIN)
          return Promise.resolve(jsonResponse(EMPTY_DISCOVERY_BODY, 200, 'OK'));
        if (origin === EU_DISCOVERY_ORIGIN)
          return Promise.resolve(jsonResponse(euChartRecord, 200, 'OK'));
        return Promise.resolve(
          jsonResponse([{}, {}], 200, 'OK', { 'X-SODA2-Fields': '[]', 'X-SODA2-Types': '[]' }),
        );
      });

      const err = await rejectionOf(
        svc.queryDataset(
          { domain: 'opendata.rdw.nl', datasetId: 'eu02-chrt', limit: 2 },
          createMockContext(),
        ),
      );

      expect(err.data).toMatchObject({
        reason: 'not_tabular',
        host: 'opendata.rdw.nl',
        dataset_id: 'eu02-chrt',
        asset_type: 'chart',
        parent_dataset_ids: ['m9d7-ebf2'],
      });
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    });

    it.each([
      ['503', () => new Response('down', { status: 503, statusText: 'Service Unavailable' })],
      [
        '429',
        () => jsonResponse({ message: 'slow' }, 429, 'Too Many Requests', { 'Retry-After': '0' }),
      ],
      ['404', () => jsonResponse({ error: 'Not found' }, 404, 'Not Found')],
      ['non-JSON 200', () => new Response('not json', { status: 200 })],
      ['JSON null', () => jsonResponse(null, 200, 'OK')],
      ['missing results array', () => jsonResponse({ resultSetSize: 0 }, 200, 'OK')],
    ])('never consults EU when US ?ids= lookup fails with %s', async (_label, usResponse) => {
      fetchSpy.mockImplementation((input) => {
        const origin = originOf(input);
        if (origin === DISCOVERY_ORIGIN) return Promise.resolve(usResponse());
        if (origin === EU_DISCOVERY_ORIGIN)
          return Promise.resolve(jsonResponse(RDW_EU_IDS_BODY, 200, 'OK'));
        return Promise.resolve(sodaNotFound());
      });

      const err = await rejectionOf(
        svc.getDataset('data.seattle.gov', 'm9d7-ebf2', createMockContext()),
      );

      expect((err.data as Record<string, unknown>).found_on_domain).toBeUndefined();
      const discoveryCalls = fetchSpy.mock.calls.filter((c) =>
        DISCOVERY_ORIGINS.has(originOf(c[0])),
      );
      expect(discoveryCalls).toHaveLength(1);
      expect(originOf(discoveryCalls[0]?.[0])).toBe(DISCOVERY_ORIGIN);
    });

    it('shares one 2,500 ms lookup budget across US + EU combined', async () => {
      vi.useFakeTimers();
      fetchSpy.mockImplementation((input, init) => {
        const origin = originOf(input);
        if (origin === DISCOVERY_ORIGIN) {
          return answerAfter(1_000, () => jsonResponse(EMPTY_DISCOVERY_BODY, 200, 'OK'))(
            input,
            init,
          );
        }
        if (origin === EU_DISCOVERY_ORIGIN) return hangUntilAborted(input, init);
        return Promise.resolve(sodaNotFound());
      });

      const { state, outcome } = track(
        svc.getDataset('data.seattle.gov', 'm9d7-ebf2', createMockContext()),
      );
      await vi.advanceTimersByTimeAsync(2_499);
      expect(state.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(state.settled).toBe(true);
      const { error } = await outcome;
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'not_found', dataset_id: 'm9d7-ebf2' },
      });
      expect(((error as McpError).data as Record<string, unknown>).found_on_domain).toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    });

    it('skips EU when US spends the entire 2,500 ms lookup budget', async () => {
      vi.useFakeTimers();
      fetchSpy.mockImplementation((input, init) => {
        const origin = originOf(input);
        if (origin === DISCOVERY_ORIGIN) {
          return answerAfter(2_500, () => jsonResponse(EMPTY_DISCOVERY_BODY, 200, 'OK'))(
            input,
            init,
          );
        }
        if (origin === EU_DISCOVERY_ORIGIN)
          return Promise.resolve(jsonResponse(RDW_EU_IDS_BODY, 200, 'OK'));
        return Promise.resolve(sodaNotFound());
      });

      const { outcome } = track(
        svc.getDataset('data.seattle.gov', 'm9d7-ebf2', createMockContext()),
      );
      await vi.advanceTimersByTimeAsync(2_500);
      await outcome;

      const euCalls = fetchSpy.mock.calls.filter((c) => originOf(c[0]) === EU_DISCOVERY_ORIGIN);
      expect(euCalls).toHaveLength(0);
    });

    it('caps US + EU lookup combined by the remaining call deadline when under 2,500 ms', async () => {
      vi.useFakeTimers();
      fetchSpy.mockImplementation((input, init) => {
        const origin = originOf(input);
        if (origin === DISCOVERY_ORIGIN) {
          return answerAfter(400, () => jsonResponse(EMPTY_DISCOVERY_BODY, 200, 'OK'))(input, init);
        }
        if (origin === EU_DISCOVERY_ORIGIN) return hangUntilAborted(input, init);
        return answerAfter(49_000, sodaNotFound)(input, init);
      });

      const { state, outcome } = track(
        svc.getDataset('data.seattle.gov', 'm9d7-ebf2', createMockContext()),
      );
      await vi.advanceTimersByTimeAsync(49_999);
      expect(state.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(state.settled).toBe(true);
      expect((await outcome).error).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'not_found', dataset_id: 'm9d7-ebf2' },
      });
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    });

    it.each(['us', 'eu'] as const)(
      'propagates caller abort during %s lookupCatalogRecord stage',
      async (stage) => {
        const controller = new AbortController();
        const cancellation = new DOMException(`Cancelled lookup in ${stage}`, 'AbortError');
        const abortOrigin = stage === 'us' ? DISCOVERY_ORIGIN : EU_DISCOVERY_ORIGIN;
        fetchSpy.mockImplementation((input, init) => {
          const origin = originOf(input);
          if (origin === abortOrigin) {
            controller.abort(cancellation);
            return hangUntilAborted(input, init);
          }
          if (origin === DISCOVERY_ORIGIN) {
            return Promise.resolve(jsonResponse(EMPTY_DISCOVERY_BODY, 200, 'OK'));
          }
          return Promise.resolve(sodaNotFound());
        });

        await expect(
          svc.getDataset(
            'data.seattle.gov',
            'm9d7-ebf2',
            createMockContext({ signal: controller.signal }),
          ),
        ).rejects.toBe(cancellation);
        expect(fetchSpy).toHaveBeenCalledTimes(stage === 'us' ? 2 : 3);
      },
    );
  });

  describe('Discovery catalog response-shape and redirect validation (#90)', () => {
    it('fails ServiceUnavailable instead of fabricating 0 results when EU fallback redirects off-host to non-Discovery JSON', async () => {
      vi.useFakeTimers();
      fetchSpy.mockImplementation((input) => {
        if (originOf(input) === DISCOVERY_ORIGIN) {
          return Promise.resolve(
            jsonResponse({ error: 'Domain not found: unknown.example.test' }, 404, 'Not Found'),
          );
        }
        const res = jsonResponse({ id: 'zzzz-9999', name: 'Off-Host' }, 200, 'OK');
        Object.defineProperty(res, 'url', { value: 'https://other.example.test/page.json' });
        return Promise.resolve(res);
      });

      const pending = rejectionOf(
        svc.findDatasets({ domain: 'unknown.example.test', limit: 1 }, createMockContext()),
      );
      await vi.runAllTimersAsync();
      const err = await pending;

      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data?.reason).not.toBe('unknown_domain');
      expect(err.data?.redirectedTo).toBe('other.example.test');
    });

    it('fails ServiceUnavailable when Discovery returns same-host JSON lacking a results array', async () => {
      vi.useFakeTimers();
      fetchSpy.mockImplementation(() => Promise.resolve(jsonResponse({ ok: true }, 200, 'OK')));

      const pending = rejectionOf(svc.findDatasets({ query: 'crime' }, createMockContext()));
      await vi.runAllTimersAsync();
      const err = await pending;

      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data?.reason).not.toBe('unknown_domain');
    });

    it('fails ServiceUnavailable rather than unknown_domain when Discovery redirects off-host to HTML', async () => {
      vi.useFakeTimers();
      fetchSpy.mockImplementation(() => {
        const res = htmlResponse(200, 'OK');
        Object.defineProperty(res, 'url', { value: 'https://login.example.test/' });
        return Promise.resolve(res);
      });

      const pending = rejectionOf(svc.findDatasets({ query: 'crime' }, createMockContext()));
      await vi.runAllTimersAsync();
      const err = await pending;

      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data?.reason).not.toBe('unknown_domain');
      expect(err.data?.redirectedTo).toBe('login.example.test');
    });
  });
});
