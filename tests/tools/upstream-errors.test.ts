/**
 * @fileoverview End-to-end error and domain handling for the Socrata tools: the
 * real SocrataService behind each tool's real handler, contract, and format(),
 * with only `globalThis.fetch` stubbed. Asserts both client surfaces — the
 * `structuredContent.error` JSON and the `content[]` text — for the upstream
 * failure shapes the service classifies (#27, #28, #37, #38, #39) and URL-shaped
 * domains (#35).
 * @module tests/tools/upstream-errors.test
 */

import type { DataCanvas } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { datasetResource } from '@/mcp-server/resources/definitions/dataset.resource.js';
import { findDatasets } from '@/mcp-server/tools/definitions/find-datasets.tool.js';
import { getDataset } from '@/mcp-server/tools/definitions/get-dataset.tool.js';
import { listPortals } from '@/mcp-server/tools/definitions/list-portals.tool.js';
import { queryDataset } from '@/mcp-server/tools/definitions/query-dataset.tool.js';
import { setCanvas } from '@/services/canvas-accessor.js';
import { KNOWN_PORTAL_COUNT } from '@/services/socrata/known-portals.js';
import { initSocrataService, resetPortalCountCache } from '@/services/socrata/socrata-service.js';
import {
  IJZP_FIELDS,
  IJZP_TYPES,
  IPU4_FIELDS,
  IPU4_TYPES,
  noSuchColumn,
  SOQL_400,
} from '../services/soql-captures.js';
import { contentText } from './content-text.js';

// The input schemas read the real activeServerConfig(): the schema defaults, since nothing parses.
vi.mock('@/config/server-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/config/server-config.js')>()),
  getServerConfig: vi.fn().mockReturnValue({ defaultDomain: 'data.seattle.gov' }),
}));

const DISCOVERY_ORIGIN = 'https://api.us.socrata.com';
const EU_DISCOVERY_ORIGIN = 'https://api.eu.socrata.com';
const DISCOVERY_ORIGINS = new Set([DISCOVERY_ORIGIN, EU_DISCOVERY_ORIGIN]);
const originOf = (input: unknown) => new URL(String(input)).origin;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

const html = (status: number) =>
  new Response('<!DOCTYPE html>\n<html><body>Page not found</body></html>', {
    status,
    headers: { 'Content-Type': 'text/html' },
  });

/** Discovery `?ids=` answer naming the portal that holds the ID (none when omitted). */
const idsAnswer = (domain?: string) =>
  json({
    results: domain ? [{ resource: { id: 'x' }, metadata: { domain } }] : [],
    resultSetSize: domain ? 1 : 0,
  });

type ErrorEnvelope = {
  code: number;
  message: string;
  data: Record<string, unknown> & { recovery?: { hint?: string } };
};

/** Pull both error surfaces off a CallToolResult. */
function errorOf(result: Awaited<ReturnType<typeof runToolContract>>) {
  expect(result.isError).toBe(true);
  const error = (result.structuredContent as { error: ErrorEnvelope }).error;
  const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
  return { error, text };
}

let fetchSpy: MockInstance<typeof fetch>;

beforeEach(() => {
  initSocrataService();
  fetchSpy = vi.spyOn(globalThis, 'fetch');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('not_found names the ID, the domain queried, and the portal holding it (#28)', () => {
  /** SODA 404s (codeless body, as live); Discovery places the ID on `holder`. */
  function route(holder?: string) {
    fetchSpy.mockImplementation((input) =>
      Promise.resolve(
        DISCOVERY_ORIGINS.has(originOf(input))
          ? idsAnswer(holder)
          : json({ error: true, message: 'Not found' }, 404),
      ),
    );
  }

  it.each([
    ['socrata_get_dataset', getDataset],
    ['socrata_query_dataset', queryDataset],
  ] as const)(
    '%s on the default domain with another portal’s ID points at that portal',
    async (_name, def) => {
      route('data.cityofnewyork.us');

      const { error, text } = errorOf(
        await runToolContract(def as typeof getDataset, { dataset_id: 'erm2-nwe9' }),
      );

      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.message).toBe('Dataset erm2-nwe9 not found on data.seattle.gov.');
      expect(error.data).toMatchObject({
        reason: 'not_found',
        domain: 'data.seattle.gov',
        dataset_id: 'erm2-nwe9',
        found_on_domain: 'data.cityofnewyork.us',
      });
      expect(error.data.recovery?.hint).toContain('data.cityofnewyork.us');
      // content[] carries the same message, hint, and reason.
      expect(text).toContain('Dataset erm2-nwe9 not found on data.seattle.gov.');
      expect(text).toContain('Recovery:');
      expect(text).toContain('data.cityofnewyork.us');
      expect(text).toContain('reason not_found');
    },
  );

  it('falls back to the static mismatch-or-retired hint when Discovery does not know the ID', async () => {
    route();

    const { error, text } = errorOf(
      await runToolContract(getDataset, { domain: 'data.cdc.gov', dataset_id: 'zzzz-9999' }),
    );

    expect(error.message).toBe('Dataset zzzz-9999 not found on data.cdc.gov.');
    expect(error.data.found_on_domain).toBeUndefined();
    const hint = error.data.recovery?.hint ?? '';
    // Leads with the portal mismatch, not retirement.
    expect(hint).toMatch(/^The ID may belong to a different portal/);
    expect(hint).toContain('socrata_find_datasets');
    expect(text).toContain(hint);
  });

  it('declares a not_found recovery on both tools that leads with the portal mismatch', () => {
    for (const def of [getDataset, queryDataset]) {
      const entry = def.errors?.find((e) => e.reason === 'not_found');
      expect(entry?.recovery).toMatch(/^The ID may belong to a different portal/);
    }
  });
});

describe('unknown_domain for hosts that are not Socrata portals (#27)', () => {
  it.each([
    ['socrata_get_dataset', getDataset],
    ['socrata_query_dataset', queryDataset],
  ] as const)('%s maps an HTML 404 to unknown_domain without echoing the page', async (_n, def) => {
    fetchSpy.mockImplementation(() => Promise.resolve(html(404)));

    const { error, text } = errorOf(
      await runToolContract(def as typeof getDataset, {
        domain: 'data.gov',
        dataset_id: 'zzzz-9999',
      }),
    );

    expect(error.data.reason).toBe('unknown_domain');
    expect(error.data.recovery?.hint).toContain('socrata_list_portals');
    expect(JSON.stringify(error)).not.toContain('DOCTYPE');
    expect(text).not.toContain('DOCTYPE');
    expect(text).toContain('reason unknown_domain');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('socrata_find_datasets maps Discovery "Domain not found" to unknown_domain with the upstream message', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(json({ error: 'Domain not found: data.sandiego.gov' }, 404)),
    );

    const { error, text } = errorOf(
      await runToolContract(findDatasets, { domain: 'data.sandiego.gov', query: 'crime' }),
    );

    expect(error.data.reason).toBe('unknown_domain');
    expect(error.message).toContain('Domain not found: data.sandiego.gov');
    expect(error.data.recovery?.hint).toContain('socrata_list_portals');
    expect(text).toContain('Domain not found: data.sandiego.gov');
    expect(text).toContain('socrata_list_portals');
    // Dropping domain drops categories and tags with it (#65).
    const dropDomain =
      'omit domain to search the US Discovery catalog, with query in place of any categories or tags, which need domain.';
    expect(error.data.recovery?.hint).toContain(dropDomain);
    expect(text).toContain(dropDomain);
  });
});

describe('rate_limited on every tool that declares it (#27)', () => {
  it.each([
    ['socrata_find_datasets', () => runToolContract(findDatasets, { query: 'crime' })],
    ['socrata_query_dataset', () => runToolContract(queryDataset, { dataset_id: 'bi63-dtpu' })],
  ] as const)('%s maps an HTML 429 to rate_limited with the recovery hint', async (_n, call) => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(
        new Response('<html><body>Too many</body></html>', {
          status: 429,
          headers: { 'Retry-After': '0' },
        }),
      ),
    );

    const { error, text } = errorOf(await call());

    expect(error.data).toMatchObject({ reason: 'rate_limited', retryable: true, retryAfter: 0 });
    expect(error.data.recovery?.hint).toContain('SOCRATA_APP_TOKEN');
    expect(text).toContain('reason rate_limited');
    expect(text).toContain('retryable');
  });
});

describe('URL-shaped and malformed domains (#35)', () => {
  it('exposes query_rejected with SoQL recovery on both surfaces (#45)', async () => {
    fetchSpy.mockImplementation((input) => {
      const url = new URL(String(input));
      if (url.origin === DISCOVERY_ORIGIN)
        return Promise.resolve(idsAnswer('data.cityofnewyork.us'));
      return Promise.resolve(
        url.search === '?%24limit=1' ? json([{ status: 'Closed' }]) : html(403),
      );
    });
    const { error, text } = errorOf(
      await runToolContract(queryDataset, {
        domain: 'data.cityofnewyork.us',
        dataset_id: 'erm2-nwe9',
        select: "sum(case when status='Closed' then 1 else 0 end)",
        limit: 5,
      }),
    );
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data.reason).toBe('query_rejected');
    expect(error.data.recovery?.hint).toContain('case(condition, value');
    expect(text).toContain('reason query_rejected');
    expect(text).toContain('case(condition, value');
    expect(JSON.stringify(error)).not.toContain('DOCTYPE');
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it.each(['discovery', 'diagnostic', 'diagnostic headers'])(
    'renders cancellation, not hostname advice, during %s (#45)',
    async (seam) => {
      const controller = new AbortController();
      fetchSpy.mockImplementation((input) => {
        const url = new URL(String(input));
        if (
          (seam === 'discovery' && url.origin === DISCOVERY_ORIGIN) ||
          (seam !== 'discovery' && url.search === '?%24limit=1')
        ) {
          const error = new DOMException('Caller cancelled the query', 'AbortError');
          controller.abort(error);
          if (seam === 'diagnostic headers') return Promise.resolve(html(403));
          return Promise.reject(error);
        }
        return Promise.resolve(
          url.origin === DISCOVERY_ORIGIN ? idsAnswer('data.cityofnewyork.us') : html(403),
        );
      });
      const { error, text } = errorOf(
        await runToolContract(
          queryDataset,
          { domain: 'data.cityofnewyork.us', dataset_id: 'erm2-nwe9', select: 'agency' },
          { context: { signal: controller.signal } },
        ),
      );
      expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(error.message).toContain('Caller cancelled the query');
      expect(text).toContain('Caller cancelled the query');
      expect(text).not.toContain('hostname');
    },
  );
  it('exposes not_tabular and dataset-only recovery on both surfaces (#42)', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(
        json({ error: true, message: 'no row or column access to non-tabular tables' }, 403),
      ),
    );
    const { error, text } = errorOf(
      await runToolContract(queryDataset, {
        domain: 'data.cityofnewyork.us',
        dataset_id: 'smk3-tmxj',
        limit: 1,
      }),
    );
    expect(error.data.reason).toBe('not_tabular');
    expect(error.data.recovery?.hint).toContain('only: "datasets"');
    expect(text).toContain('reason not_tabular');
    expect(text).toContain('only: "datasets"');
    // One 403, never retried, and one Discovery lookup (#74), which this mock answers with the same 403.
    const sodaRequests = fetchSpy.mock.calls.filter((c) => !DISCOVERY_ORIGINS.has(originOf(c[0])));
    expect(sodaRequests).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
  it('socrata_query_dataset reports the normalized domain on both surfaces', async () => {
    fetchSpy.mockImplementation(() => Promise.resolve(json([{ a: '1' }])));

    const result = await runToolContract(queryDataset, {
      domain: 'HTTPS://Data.CDC.gov/browse?x=1',
      dataset_id: 'bi63-dtpu',
    });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { domain: string }).domain).toBe('data.cdc.gov');
    const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
    expect(text).toContain('on data.cdc.gov');
    expect(text).not.toContain('HTTPS://');
    expect(originOf(fetchSpy.mock.calls[0]?.[0])).toBe('https://data.cdc.gov');
  });

  it('socrata_get_dataset reports the normalized domain on both surfaces', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(json({ id: 'bi63-dtpu', name: 'Leading Causes of Death', columns: [] })),
    );

    const result = await runToolContract(getDataset, {
      domain: 'https://data.cdc.gov/',
      dataset_id: 'bi63-dtpu',
    });

    expect((result.structuredContent as { domain: string }).domain).toBe('data.cdc.gov');
    const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
    expect(text).toContain('**Domain:** data.cdc.gov');
  });

  it('socrata_find_datasets scopes Discovery to the bare host', async () => {
    fetchSpy.mockImplementation(() => Promise.resolve(json({ results: [], resultSetSize: 0 })));

    await runToolContract(findDatasets, { domain: 'https://data.cdc.gov/', query: 'vaccination' });

    expect(new URL(String(fetchSpy.mock.calls[0]?.[0])).searchParams.get('domains')).toBe(
      'data.cdc.gov',
    );
  });

  it.each([
    ['socrata_find_datasets', () => runToolContract(findDatasets, { domain: 'not a host' })],
    [
      'socrata_get_dataset',
      () => runToolContract(getDataset, { domain: 'not a host', dataset_id: 'bi63-dtpu' }),
    ],
    [
      'socrata_query_dataset',
      () => runToolContract(queryDataset, { domain: 'not a host', dataset_id: 'bi63-dtpu' }),
    ],
  ] as const)(
    '%s fails an unparseable domain as invalid_domain before any request',
    async (_n, call) => {
      const { error, text } = errorOf(await call());

      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data).toMatchObject({ reason: 'invalid_domain', domain: 'not a host' });
      expect(error.message).toContain('"not a host"');
      expect(error.data.recovery?.hint).toContain('socrata_list_portals');
      expect(text).toContain('reason invalid_domain');
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );
});

describe('socrata_list_portals advertises no error contract (#31)', () => {
  it('has no errors field at all', () => {
    expect(listPortals.errors).toBeUndefined();
    expect('errors' in listPortals).toBe(false);
  });
});

/**
 * A `fetch` that never answers on its own: it settles only when its signal
 * aborts, rejecting with the signal's reason.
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

describe('the 50-second call deadline on every tool that reaches an upstream (#59)', () => {
  beforeEach(() => {
    resetPortalCountCache();
    vi.useFakeTimers();
    fetchSpy.mockImplementation(hangUntilAborted);
  });

  afterEach(() => {
    vi.useRealTimers();
    resetPortalCountCache();
  });

  const deadlineOf = (errors: readonly { reason: string; recovery: string }[] | undefined) =>
    errors?.find((e) => e.reason === 'retry_deadline_exceeded');

  it.each([
    [
      'socrata_find_datasets',
      () => runToolContract(findDatasets, { query: 'crime' }),
      deadlineOf(findDatasets.errors),
      'api.us.socrata.com',
    ],
    [
      'socrata_get_dataset',
      () =>
        runToolContract(getDataset, { domain: 'data.cityofnewyork.us', dataset_id: 'erm2-nwe9' }),
      deadlineOf(getDataset.errors),
      'data.cityofnewyork.us',
    ],
    [
      'socrata_query_dataset',
      () =>
        runToolContract(queryDataset, {
          domain: 'data.cityofnewyork.us',
          dataset_id: 'erm2-nwe9',
          order: 'borough',
        }),
      deadlineOf(queryDataset.errors),
      'data.cityofnewyork.us',
    ],
  ] as const)(
    '%s fails with a retryable Timeout and its own recovery when the upstream never answers',
    async (_name, call, declared, host) => {
      const pending = call();
      await vi.advanceTimersByTimeAsync(50_000);
      const { error, text } = errorOf(await pending);

      expect(declared).toMatchObject({ code: JsonRpcErrorCode.Timeout, retryable: true });
      expect(error.code).toBe(JsonRpcErrorCode.Timeout);
      expect(error.message).toBe(
        `The request to ${host} did not complete within this call's 50-second time limit.`,
      );
      expect(error.data).toMatchObject({
        reason: 'retry_deadline_exceeded',
        host,
        deadlineMs: 50_000,
        retryable: true,
      });
      expect(error.data.recovery?.hint).toBe(declared?.recovery);
      expect(text).toContain(declared?.recovery ?? '<no recovery>');
      expect(text).toContain('reason retry_deadline_exceeded · retryable');
    },
  );

  it('socrata_list_portals returns its curated catalog with null counts when the count refresh outlasts the deadline (#31)', async () => {
    const pending = runToolContract(listPortals, {});
    await vi.advanceTimersByTimeAsync(50_000);
    const result = await pending;

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      portals: { domain: string; dataset_count: number | null }[];
      totalCount: number;
    };
    expect(KNOWN_PORTAL_COUNT).toBe(61);
    expect(structured.totalCount).toBe(KNOWN_PORTAL_COUNT);
    expect(structured.portals).toHaveLength(61);
    expect(structured.portals.every((p) => p.dataset_count === null)).toBe(true);
    const text = contentText(result);
    expect(text).toContain('| data.cityofchicago.org | City of Chicago | unavailable |');
    expect(text).not.toContain('retry_deadline_exceeded');
  });

  it('keeps the served page on both surfaces when only the wider query answers', async () => {
    fetchSpy
      .mockImplementationOnce(hangUntilAborted)
      .mockResolvedValueOnce(json([{ bbl: '*first*' }, { bbl: 'second' }, { bbl: 'hidden' }]));
    const pending = runToolContract(queryDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: 'erm2-nwe9',
      order: 'bbl',
      limit: 2,
      offset: 7,
      stage: false,
    });
    await vi.advanceTimersByTimeAsync(50_000);
    const result = await pending;
    expect(result.structuredContent).toMatchObject({
      rows: [{ bbl: '*first*' }, { bbl: 'second' }],
      row_count: 2,
      total_count: 10,
      assembled_query: '$order=bbl $limit=2 $offset=7',
      truncated: true,
    });
    const text = contentText(result);
    expect(text).toContain('$order=bbl $limit=2 $offset=7');
    expect(text).toContain('Total matching rows: 10');
    expect(text).toContain('first');
    expect(text).toContain('second');
    expect(text).not.toContain('hidden');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('recommends narrowing the query without prescribing a smaller page', () => {
    const recovery = deadlineOf(queryDataset.errors)?.recovery;
    expect(recovery).toContain('where');
    expect(recovery).not.toContain('smaller limit');
    expect(recovery).toContain('order');
  });

  it('names the search filters in the socrata_find_datasets recovery, categories and tags with domain', () => {
    expect(deadlineOf(findDatasets.errors)?.recovery).toBe(
      'Retry with a narrower search: set domain, add categories or tags alongside domain, or use a more specific query.',
    );
  });

  it('bounds a socrata://datasets read by the same deadline', async () => {
    const params = datasetResource.params!.parse({
      domain: 'data.cityofnewyork.us',
      datasetId: 'erm2-nwe9',
    });
    const pending = Promise.resolve()
      .then(() => datasetResource.handler(params, createMockContext()))
      .then(
        () => new Error('expected a rejection'),
        (err: unknown) => err,
      );
    await vi.advanceTimersByTimeAsync(50_000);

    expect(await pending).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded', host: 'data.cityofnewyork.us' },
    });
  });

  it('reports a caller abort during the portal-count refresh as cancelled, not as a degraded listing', async () => {
    const controller = new AbortController();
    fetchSpy.mockImplementation((input, init) => {
      controller.abort(new DOMException('Caller cancelled the listing', 'AbortError'));
      return hangUntilAborted(input, init);
    });

    const { error, text } = errorOf(
      await runToolContract(listPortals, {}, { context: { signal: controller.signal } }),
    );

    expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(error.message).toContain('Caller cancelled the listing');
    expect(text).toContain('Caller cancelled the listing');
  });
});

describe('socrata://datasets/{domain}/{datasetId} inherits the service classification', () => {
  it('normalizes the domain segment before building the request', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(json({ id: 'bi63-dtpu', name: 'Leading Causes of Death', columns: [] })),
    );

    const params = datasetResource.params!.parse({
      domain: 'DATA.CDC.GOV',
      datasetId: 'bi63-dtpu',
    });
    const result = await datasetResource.handler(params, createMockContext());

    expect(result.domain).toBe('data.cdc.gov');
    expect(originOf(fetchSpy.mock.calls[0]?.[0])).toBe('https://data.cdc.gov');
  });

  it('fails a cross-portal ID as not_found naming the ID, domain, and holding portal', async () => {
    fetchSpy.mockImplementation((input) =>
      Promise.resolve(
        originOf(input) === DISCOVERY_ORIGIN
          ? idsAnswer('data.cityofnewyork.us')
          : json({ code: 'not_found', error: true, message: 'Not found' }, 404),
      ),
    );

    const params = datasetResource.params!.parse({
      domain: 'data.seattle.gov',
      datasetId: 'erm2-nwe9',
    });
    await expect(datasetResource.handler(params, createMockContext())).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: 'Dataset erm2-nwe9 not found on data.seattle.gov.',
      data: {
        reason: 'not_found',
        domain: 'data.seattle.gov',
        dataset_id: 'erm2-nwe9',
        found_on_domain: 'data.cityofnewyork.us',
      },
    });
  });
});

describe('socrata_query_dataset soql_error recovery chosen per upstream code (#29)', () => {
  /** Live-captured 400 bodies (43nn-pn8j), expanded SELECT shortened. */
  const echo = (clause: string) =>
    `position: Map(row -> 1, column -> 40, line -> "SELECT \`camis\`, \`dba\`, \`boro\` ${clause} LIMIT 2\\n                                       ^")`;
  const bodies = {
    malformed: {
      code: 'query.compiler.malformed',
      error: true,
      message:
        "Could not parse SoQL query \"select DBA, BORO, CUISINE DESCRIPTION, GRADE limit 2\" at line 1 character 27: Expected one of end of input, `,', or `AS', but got `DESCRIPTION'",
      data: { query: 'select DBA, BORO, CUISINE DESCRIPTION, GRADE limit 2', position: {} },
    },
    noSuchColumn: {
      message: `Query coordinator error: query.soql.no-such-column; No such column: Manhattan; ${echo('WHERE `boro` = `Manhattan`')}`,
      errorCode: 'query.soql.no-such-column',
      data: { column: 'Manhattan', dataset: 'foxtrot.15649', position: { row: 1, column: 40 } },
    },
    typeMismatch: {
      message: `Query coordinator error: query.soql.type-mismatch; Type mismatch for op$=, is number; ${echo('WHERE `boro` = 5')}`,
      errorCode: 'query.soql.type-mismatch',
      data: { function: 'op$=', type: 'number', dataset: 'foxtrot.15649' },
    },
    unmappedCode: {
      message: `Query coordinator error: query.soql.unsupported-operation; Unsupported operation; ${echo('')}`,
      errorCode: 'query.soql.unsupported-operation',
      data: { column: 'boro', dataset: 'foxtrot.15649' },
    },
  } as const;

  /**
   * Every request answers `body` with HTTP 400 — the field-type read a type
   * mismatch or a named unknown column makes (#73) included, so that read
   * fails and the column-free hint stands. `requests` counts both.
   */
  async function querying(body: unknown, input: Record<string, unknown>, requests = 1) {
    fetchSpy.mockImplementation(() => Promise.resolve(json(body, 400)));
    const result = errorOf(
      await runToolContract(queryDataset, {
        domain: 'data.cityofnewyork.us',
        dataset_id: '43nn-pn8j',
        limit: 2,
        ...input,
      }),
    );
    expect(result.error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(result.error.data.reason).toBe('soql_error');
    expect(result.error.message).not.toContain('position: Map(');
    expect(result.text).not.toContain('position: Map(');
    expect(result.text).toContain('reason soql_error');
    // A cast a hint names renders as a code span in content[] (#73).
    expect(result.text.replaceAll('`', '')).toContain(
      result.error.data.recovery?.hint ?? '<no hint>',
    );
    expect(fetchSpy).toHaveBeenCalledTimes(requests);
    return result;
  }

  it('a display label in select (parse error) points at API field names', async () => {
    const { error } = await querying(bodies.malformed, {
      select: 'DBA, BORO, CUISINE DESCRIPTION, GRADE',
    });

    expect(error.data.socrataCode).toBe('query.compiler.malformed');
    expect(error.data.column).toBeUndefined();
    const hint = error.data.recovery?.hint ?? '';
    expect(hint).toMatch(/^Reference columns by API field name/);
    expect(hint).toContain('field_name');
    expect(hint).toContain('socrata_get_dataset');
    expect(hint).toContain('cuisine_description');
  });

  it('an unquoted text value names the token and gives both fixes', async () => {
    const { error, text } = await querying(bodies.noSuchColumn, { where: 'boro=Manhattan' }, 2);

    expect(error.data.socrataCode).toBe('query.soql.no-such-column');
    expect(error.data.column).toBe('Manhattan');
    expect(error.message).toContain('No such column: Manhattan');
    const hint = error.data.recovery?.hint ?? '';
    expect(hint).toContain('"Manhattan" is not a column');
    // Fix 1: use a field_name. Fix 2: single-quote the text value.
    expect(hint).toContain('field_name');
    expect(hint).toContain("'Manhattan'");
    expect(text).toContain('No such column: Manhattan');
  });

  it('a type mismatch without field types gets the quoting rule and the casts', async () => {
    const { error, text } = await querying(bodies.typeMismatch, { where: 'boro=5' }, 2);

    expect(error.data.socrataCode).toBe('query.soql.type-mismatch');
    expect(error.data).not.toHaveProperty('referenced_columns');
    const hint = error.data.recovery?.hint ?? '';
    expect(hint).toMatch(/^An operator or function got a value of the wrong type\./);
    expect(hint).toContain('data_type');
    expect(hint).toContain("single-quoted strings (year='2020')");
    expect(hint).toContain('a quoted value matches only as stored');
    expect(hint).toContain('bare literals (year=2020)');
    expect(hint).toContain('col::number, col::text, or col::floating_timestamp');
    expect(hint).toContain("'2026-10-01'");
    expect(hint).toContain("'2026-10-01T00:00:00Z'");
    expect(text).toContain('`col::number`, `col::text`, or `col::floating_timestamp`');
  });

  it('an unmapped code falls back to the declared generic recovery', async () => {
    const { error } = await querying(bodies.unmappedCode, { select: 'boro' });

    expect(error.data.socrataCode).toBe('query.soql.unsupported-operation');
    expect(error.data.column).toBe('boro');
    const declared = queryDataset.errors?.find((e) => e.reason === 'soql_error')?.recovery;
    expect(declared).toBeDefined();
    expect(error.data.recovery?.hint).toBe(declared);
  });

  it('a no-such-column without data.column still names field names and quoting', async () => {
    const { data: _dropped, ...codeOnly } = bodies.noSuchColumn;
    const { error } = await querying(codeOnly, { select: 'problem' });

    expect(error.data.column).toBeUndefined();
    const hint = error.data.recovery?.hint ?? '';
    // The code-specific hint, not the declared generic one (which also names both).
    expect(hint).toMatch(/^An identifier is not a column/);
    expect(hint).toContain('field_name');
    expect(hint).toContain('single-quote');
  });

  it.each([
    ['group without select', SOQL_400.groupWithoutSelect, { group: 'boro' }, 'camis'],
    [
      'select aggregate without group',
      SOQL_400.selectAggWithoutGroup,
      { select: 'boro, count(*) as n' },
      'boro',
    ],
    [
      'grouped query ordered by non-grouped column',
      SOQL_400.groupedNonGroupedOrder,
      { select: 'boro, count(*) as n', group: 'boro', order: 'dba' },
      'dba',
    ],
    [
      'having without select or group',
      SOQL_400.havingWithoutGroup,
      { having: 'count(*) > 1' },
      'camis',
    ],
    [
      'order aggregate without select or group',
      SOQL_400.orderAggregateWithoutGroup,
      { order: 'count(*)' },
      'camis',
    ],
  ])(
    'column-not-in-group-bys (%s) names the column, explains SELECT * expansion, and makes zero $limit=0 reads (#85)',
    async (_label, body, clauses, expectedColumn) => {
      const { error, text } = await querying(body, clauses, 1);

      expect(error.data.socrataCode).toBe('query.soql.column-not-in-group-bys');
      expect(error.data.column).toBe(expectedColumn);
      expect(error.data).not.toHaveProperty('referenced_columns');
      expect(error.data).not.toHaveProperty('similar_columns');
      const hint = error.data.recovery?.hint ?? '';
      expect(hint).toContain(`Column "${expectedColumn}" is not in group or aggregated.`);
      expect(hint).toContain('select');
      expect(hint).toContain('order');
      expect(hint).toContain('SELECT *');
      expect(hint).toContain('select="boro, count(*) as n"');
      expect(hint).toContain('group="boro"');
      // `literals` renders every Markdown-active syntax token as a code span in content[].
      expect(text).toContain('`SELECT *`');
      expect(text).toContain('`select="boro, count(*) as n"`');
      expect(text).toContain('`group="boro"`');
      expect(text).not.toContain('count(\\*)');
      expect(text).not.toContain('SELECT \\*');
    },
  );

  it('column-not-in-group-bys handles absent data.column cleanly with zero $limit=0 reads (#85)', async () => {
    const body = {
      message:
        'Query coordinator error: query.soql.column-not-in-group-bys; Column is not in group by',
      errorCode: 'query.soql.column-not-in-group-bys',
      data: { dataset: 'foxtrot.15649' },
    };
    const { error, text } = await querying(body, { group: 'boro' }, 1);

    expect(error.data.socrataCode).toBe('query.soql.column-not-in-group-bys');
    expect(error.data.column).toBeUndefined();
    const hint = error.data.recovery?.hint ?? '';
    expect(hint).toMatch(/^A column in the query is not in group or aggregated\./);
    expect(hint).toContain('SELECT *');
    expect(text).toContain('`select="boro, count(*) as n"`');
    expect(text).not.toContain('count(\\*)');
  });

  it('column-not-in-group-bys sanitizes Markdown-hostile and multiline data.column via inlineUpstream (#85)', async () => {
    const body = {
      message:
        "Query coordinator error: query.soql.column-not-in-group-bys; Column 'bad*col' is not in group by",
      errorCode: 'query.soql.column-not-in-group-bys',
      data: { column: 'bad*col\n# injected [x](https://evil.test)', dataset: 'foxtrot.15649' },
    };
    const { error, text } = await querying(body, { group: 'boro' }, 1);

    const hint = error.data.recovery?.hint ?? '';
    expect(hint).not.toContain('\n');
    expect(hint).toContain('Column "bad*col # injected [x](https://evil.test)"');
    expect(text).toContain('`bad*col # injected [x](https://evil.test)`');
    expect(text).not.toContain('\n# injected');
    expect(text).not.toContain('count(\\*)');
  });

  it('aggregate-in-ungrouped-context names permitted contexts, directs to having with group, and makes zero $limit=0 reads (#85)', async () => {
    const { error, text } = await querying(SOQL_400.whereAggregate, { where: 'count(*) > 1' }, 1);

    expect(error.data.socrataCode).toBe('query.soql.aggregate-in-ungrouped-context');
    expect(error.data.column).toBeUndefined();
    expect(error.data).not.toHaveProperty('referenced_columns');
    expect(error.data).not.toHaveProperty('similar_columns');
    const hint = error.data.recovery?.hint ?? '';
    expect(hint).toContain('select');
    expect(hint).toContain('having');
    expect(hint).toContain('grouped order');
    expect(hint).toContain('where');
    expect(hint).toContain('group');
    expect(hint).toContain('select="boro, count(*) as n"');
    expect(hint).toContain('having="count(*) > 1"');
    expect(text).toContain('`select="boro, count(*) as n"`');
    expect(text).toContain('`group="boro"`');
    expect(text).toContain('`having="count(*) > 1"`');
    expect(text).not.toContain('count(\\*)');
  });

  it.each([
    ['embedded apostrophe in where', SOQL_400.whereEmbeddedApostrophe, { where: "dba='WENDY'S'" }],
    ['repeated WHERE keyword', SOQL_400.whereRepeatedKeyword, { where: "WHERE boro='Manhattan'" }],
    ['repeated SELECT keyword', SOQL_400.selectRepeatedKeyword, { select: 'SELECT boro' }],
    [
      'repeated GROUP BY keyword',
      SOQL_400.groupRepeatedKeyword,
      { select: 'boro, count(*) as n', group: 'GROUP BY boro' },
    ],
    [
      'repeated HAVING keyword',
      SOQL_400.havingRepeatedKeyword,
      { select: 'boro, count(*) as n', group: 'boro', having: 'HAVING count(*) > 1' },
    ],
    ['repeated ORDER BY keyword', SOQL_400.orderRepeatedKeyword, { order: 'ORDER BY boro' }],
  ])(
    'query.compiler.malformed (%s) covers field names, single quotes, doubled apostrophes, and omitted clause keywords with zero $limit=0 reads (#85)',
    async (_label, body, clauses) => {
      const { error, text } = await querying(body, clauses, 1);

      expect(error.data.socrataCode).toBe('query.compiler.malformed');
      expect(error.data.column).toBeUndefined();
      const hint = error.data.recovery?.hint ?? '';
      expect(hint).toMatch(/^Reference columns by API field name/);
      expect(hint).toContain('field_name');
      expect(hint).toContain('socrata_get_dataset');
      expect(hint).toContain('cuisine_description');
      expect(hint).toContain("boro='Manhattan'");
      expect(hint).toContain("dba='WENDY''S'");
      for (const kw of ['SELECT', 'WHERE', 'GROUP BY', 'HAVING', 'ORDER BY']) {
        expect(hint).toContain(kw);
      }
      expect(text).toContain("`boro='Manhattan'`");
      expect(text).toContain("`dba='WENDY''S'`");
    },
  );

  it('soql_error contract when notes grouping and aggregate-context errors (#85)', () => {
    const entry = queryDataset.errors?.find((e) => e.reason === 'soql_error');
    expect(entry?.when).toMatch(/grouping|aggregate/i);
  });
});

describe('socrata_query_dataset soql_error names the columns behind the fix (#73)', () => {
  const CHICAGO = { domain: 'data.cityofchicago.org', dataset_id: 'ijzp-q8t2' };

  /** A bare `$limit=0` answer as live: body `[]`, every field's type in the headers. */
  const bareRows = (fields: string[], types: string[]) => () =>
    json([], 200, {
      'X-SODA2-Fields': JSON.stringify(fields),
      'X-SODA2-Types': JSON.stringify(types),
    });
  const chicagoFields = bareRows(IJZP_FIELDS, IJZP_TYPES);
  const isBareRead = (input: unknown) => new URL(String(input)).search === '?%24limit=0';

  /** The query answers HTTP 400 with `body`; the field-type read answers `bare()`. */
  async function failing(
    body: unknown,
    bare: () => Response,
    target: { domain: string; dataset_id: string },
    clauses: Record<string, string>,
  ) {
    fetchSpy.mockImplementation((input) =>
      Promise.resolve(isBareRead(input) ? bare() : json(body, 400)),
    );
    return errorOf(
      await runToolContract(queryDataset, { ...target, limit: 2, stage: false, ...clauses }),
    );
  }

  const RULES =
    "Text columns need single-quoted strings (year='2020'), and a quoted value matches only as stored; Number columns use bare literals (year=2020).";

  it.each([
    [
      'district = 11',
      SOQL_400.districtEquals11,
      chicagoFields,
      CHICAGO,
      { where: 'district = 11' },
      { field_name: 'district', type: 'text' },
      ['district::number', 'district::floating_timestamp'],
    ],
    [
      "id like '1234567%'",
      SOQL_400.idLike,
      chicagoFields,
      CHICAGO,
      { where: "id like '1234567%'" },
      { field_name: 'id', type: 'number' },
      ['id::text', 'id::floating_timestamp'],
    ],
    [
      'date_extract_y(issuance_date) as yr',
      SOQL_400.dateExtractOnText,
      bareRows(IPU4_FIELDS, IPU4_TYPES),
      { domain: 'data.cityofnewyork.us', dataset_id: 'ipu4-2q9a' },
      { select: 'date_extract_y(issuance_date) as yr' },
      { field_name: 'issuance_date', type: 'text' },
      ['issuance_date::number', 'issuance_date::floating_timestamp'],
    ],
  ])(
    'a type mismatch on %s names the column, its type, and the casts to its other types on both surfaces',
    async (_label, body, bare, target, clauses, column, [castA, castB]) => {
      const { error, text } = await failing(body, bare, target, clauses);
      const name = column.field_name;

      expect(error.data).toMatchObject({
        reason: 'soql_error',
        socrataCode: 'query.soql.type-mismatch',
        referenced_columns: [column],
      });
      // A cast to the column's own type repeats the mismatch, so it is never offered.
      expect(error.data.recovery?.hint).toBe(
        `The query names ${name} (${column.type}). ${RULES} To use a column as another type, cast it: ${castA} or ${castB}.`,
      );
      // Each field name and cast renders as code, so it reads back without escapes.
      expect(text).toContain(
        `Recovery: The query names \`${name}\` (${column.type}). ${RULES} To use a column as another type, cast it: \`${castA}\` or \`${castB}\`.`,
      );
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ['inspection_date', 'floating_timestamp', "inspection_date >= '2026-10-01'"],
    ['inspection_date', 'calendar_date', "inspection_date >= '2026-10-01'"],
    [':updated_at', 'fixed_timestamp', ":updated_at >= '2026-10-01T00:00:00Z'"],
  ])(
    'offers a quoted ISO comparison for %s (%s) on both surfaces',
    async (field_name, type, example) => {
      const { error, text } = await failing(
        SOQL_400.districtEquals11,
        bareRows([field_name], [type]),
        { domain: 'data.cityofnewyork.us', dataset_id: '43nn-pn8j' },
        { where: `${field_name} >= 2026-10-01` },
      );
      expect(error.data).toMatchObject({
        reason: 'soql_error',
        socrataCode: 'query.soql.type-mismatch',
        referenced_columns: [{ field_name, type }],
      });
      const hint = error.data.recovery?.hint;
      expect(hint).toContain(`${field_name} (${type})`);
      expect(hint).toContain(example);
      expect(hint).not.toContain('::');
      expect(text.replaceAll('`', '')).toContain(hint);
      expect(text).toContain(`\`${example}\``);
    },
  );

  it.each(['floating_timestamp', 'fixed_timestamp', 'text'])(
    'does not blame the first of two references (%s and number)',
    async (type) => {
      const { error, text } = await failing(
        SOQL_400.districtEquals11,
        bareRows(['inspection_date', 'score'], [type, 'number']),
        { domain: 'data.cityofnewyork.us', dataset_id: '43nn-pn8j' },
        { where: "inspection_date >= '2026-10-01' AND score > 'abc'" },
      );
      const hint = error.data.recovery?.hint;
      expect(hint).toContain(`inspection_date (${type}) and score (number)`);
      expect(hint).toContain('Check each comparison');
      expect(hint).not.toContain('::');
      expect(text.replaceAll('`', '')).toContain(hint);
    },
  );

  it('an unknown function points at the SoQL function list, with no extra request', async () => {
    const { error, text } = await failing(SOQL_400.noSuchFunction, chicagoFields, CHICAGO, {
      select: 'substr(case_number, 1, 2) as p',
    });
    const hint = error.data.recovery?.hint ?? '';

    expect(error.data.socrataCode).toBe('query.soql.no-such-function');
    expect(hint).toBe(
      'SoQL has no function by that name. A cast is written col::type, such as col::number, not as a function. The functions SoQL supports are listed at https://dev.socrata.com/docs/functions/.',
    );
    expect(hint).not.toContain('field_name');
    expect(hint).not.toContain('quot');
    expect(text).toContain('https://dev.socrata.com/docs/functions/');
    expect(text).toContain('`col::type`');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'primary_description',
      SOQL_400.primaryDescription,
      ['primary_type', 'description', 'location_description'],
    ],
    ['distrct', noSuchColumn('distrct'), ['district']],
    ['comunity_area', noSuchColumn('comunity_area'), ['community_area']],
  ])(
    'an unknown column %s names the similar field names on both surfaces',
    async (token, body, similar) => {
      const { error, text } = await failing(body, chicagoFields, CHICAGO, {
        select: `id, ${token}`,
      });

      expect(error.data).toMatchObject({ column: token, similar_columns: similar });
      expect(error.data.recovery?.hint).toBe(
        `"${token}" is not a column. Similar field names: ${similar.join(', ')}. If it is a text value, single-quote it ('${token}').`,
      );
      expect(text).toContain(
        `Similar field names: ${similar.map((name) => `\`${name}\``).join(', ')}.`,
      );
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    },
  );

  it('an unknown column nothing resembles keeps the token-and-both-fixes hint (Manhattan)', async () => {
    const { error } = await failing(noSuchColumn('Manhattan'), chicagoFields, CHICAGO, {
      where: 'block = Manhattan',
    });

    expect(error.data).not.toHaveProperty('similar_columns');
    expect(error.data.recovery?.hint).toBe(
      `"Manhattan" is not a column. If it names a column, use its API field_name from socrata_get_dataset; if it is a text value, single-quote it ('Manhattan').`,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('reports a caller abort during the field-type read as cancelled, not as a soql_error', async () => {
    const controller = new AbortController();
    fetchSpy.mockImplementation((input, init) => {
      if (!isBareRead(input)) return Promise.resolve(json(SOQL_400.districtEquals11, 400));
      controller.abort(new DOMException('Caller cancelled the query', 'AbortError'));
      return hangUntilAborted(input, init);
    });

    const { error, text } = errorOf(
      await runToolContract(
        queryDataset,
        { ...CHICAGO, where: 'district = 11', stage: false },
        { context: { signal: controller.signal } },
      ),
    );

    expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(text).toContain('Caller cancelled the query');
    expect(text).not.toContain('reason soql_error');
  });
});

describe('socrata_get_dataset declares rate_limited', () => {
  it('maps a 429 to rate_limited with the recovery hint on both surfaces', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(
        new Response('<html><body>Too many</body></html>', {
          status: 429,
          headers: { 'Retry-After': '0' },
        }),
      ),
    );

    const { error, text } = errorOf(
      await runToolContract(getDataset, { domain: 'data.cdc.gov', dataset_id: 'bi63-dtpu' }),
    );

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({ reason: 'rate_limited', retryable: true, retryAfter: 0 });
    expect(error.data.recovery?.hint).toContain('SOCRATA_APP_TOKEN');
    expect(text).toContain('reason rate_limited');
    expect(text).toContain('SOCRATA_APP_TOKEN');
  });

  it('declares the same rate_limited contract entry as the other upstream tools', () => {
    const entryOf = (def: typeof getDataset | typeof queryDataset | typeof findDatasets) =>
      def.errors?.find((e) => e.reason === 'rate_limited');
    const entry = entryOf(getDataset);
    expect(entry).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable, retryable: true });
    expect(entry?.recovery).toBe(entryOf(queryDataset)?.recovery);
  });
});

describe('socrata_find_datasets column_names carry SoQL field names (#29)', () => {
  function discovery(resource: Record<string, unknown>) {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(
        json({
          results: [
            {
              resource: {
                id: '43nn-pn8j',
                name: 'DOHMH Restaurant Inspection Results',
                ...resource,
              },
              metadata: { domain: 'data.cityofnewyork.us' },
              classification: {},
            },
          ],
          resultSetSize: 1,
        }),
      ),
    );
  }

  it('returns field names on structuredContent and content[], without labels or computed regions', async () => {
    discovery({
      columns_name: ['DBA', 'CUISINE DESCRIPTION', 'GRADE DATE', 'Census Tract', ''],
      columns_field_name: [
        'dba',
        'cuisine_description',
        'grade_date',
        'census_tract',
        ':@computed_region_f5dn_yrer',
      ],
    });

    const result = await runToolContract(findDatasets, {
      query: 'DOHMH restaurant inspection results',
      domain: 'data.cityofnewyork.us',
      limit: 1,
    });

    expect(result.isError).toBeFalsy();
    const names = (result.structuredContent as { results: { column_names: string[] }[] }).results[0]
      ?.column_names;
    expect(names).toEqual(['dba', 'cuisine_description', 'grade_date', 'census_tract']);
    for (const n of names ?? []) {
      expect(n).not.toMatch(/[\sA-Z]/);
      expect(n).not.toContain(':@computed_region_');
    }
    const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
    expect(text).toContain(
      '**Columns (field names):** dba, cuisine_description, grade_date, census_tract',
    );
    expect(text).not.toContain('CUISINE DESCRIPTION');
    expect(text).not.toContain(':@computed_region_');
  });

  it('a sparse result without columns_field_name yields column_names: [] and no Columns line', async () => {
    discovery({ columns_name: ['DBA', 'CUISINE DESCRIPTION'] });

    const result = await runToolContract(findDatasets, { query: 'x' });

    const first = (result.structuredContent as { results: { column_names: string[] }[] })
      .results[0];
    expect(first?.column_names).toEqual([]);
    const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
    expect(text).not.toContain('**Columns');
    expect(text).not.toContain('CUISINE DESCRIPTION');
  });
});

describe('hosts that do not serve the SODA API reach the caller typed, on the first attempt (#37, #38, #39)', () => {
  /** Live Bun 1.4 shape of a DNS name-not-found `fetch` rejection. */
  const enotfound = (hostname: string) =>
    Object.assign(new TypeError(`getaddrinfo ENOTFOUND ${hostname}`), {
      code: 'ENOTFOUND',
      errno: 4,
      syscall: 'getaddrinfo',
      hostname,
    });

  /** data.oxnard.org 30x → oxnardca.opengov.com/data, 200 application/json (live). */
  const opengov = () => {
    const res = json({ entryScript: '/reporting-classic-app/assets/javascripts/rapp.js' });
    Object.defineProperty(res, 'url', { value: 'https://oxnardca.opengov.com/data' });
    Object.defineProperty(res, 'redirected', { value: true });
    return res;
  };

  /** data.cityofberkeley.info's gateway answer to an unknown dataset ID (live, IP redacted). */
  const gateway403 = () =>
    new Response(
      '{"page_title":"Web Page Blocked!","display_message":"The page cannot be displayed.","client_IP":"192.0.2.1","attack_ID":"20000009",}',
      { status: 403, headers: { 'Content-Type': 'text/html' } },
    );

  const sodaCalls = () => fetchSpy.mock.calls.filter((c) => !DISCOVERY_ORIGINS.has(originOf(c[0])));

  it.each([
    ['socrata_get_dataset', getDataset],
    ['socrata_query_dataset', queryDataset],
  ] as const)(
    '%s maps an unresolvable hostname to unknown_domain with the recovery hint',
    async (_n, def) => {
      fetchSpy.mockImplementation(() => Promise.reject(enotfound('www.data.cityofnewyork.us')));

      const { error, text } = errorOf(
        await runToolContract(def as typeof getDataset, {
          domain: 'www.data.cityofnewyork.us',
          dataset_id: 'erm2-nwe9',
        }),
      );

      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.data.reason).toBe('unknown_domain');
      expect(error.message).toContain('www.data.cityofnewyork.us');
      expect(error.data.recovery?.hint).toContain('socrata_list_portals');
      expect(text).toContain('reason unknown_domain');
      expect(text).toContain(error.data.recovery?.hint ?? '<no hint>');
      // Before the fix: 4 attempts over ~4 s and a raw message with no reason.
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['socrata_get_dataset', getDataset],
    ['socrata_query_dataset', queryDataset],
  ] as const)(
    '%s maps an off-host redirect to a non-Socrata JSON page to unknown_domain (data.oxnard.org)',
    async (_n, def) => {
      fetchSpy.mockImplementation(() => Promise.resolve(opengov()));

      const { error, text } = errorOf(
        await runToolContract(def as typeof getDataset, {
          domain: 'data.oxnard.org',
          dataset_id: 'zzzz-9999',
        }),
      );

      expect(error.data).toMatchObject({
        reason: 'unknown_domain',
        host: 'data.oxnard.org',
        redirectedTo: 'oxnardca.opengov.com',
      });
      expect(error.data.recovery?.hint).toContain('socrata_list_portals');
      expect(text).toContain('oxnardca.opengov.com');
      expect(text).toContain('reason unknown_domain');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    },
  );

  it('socrata_get_dataset maps a gateway 403 on an unknown ID to not_found with the recovery hint (data.cityofberkeley.info)', async () => {
    fetchSpy.mockImplementation((input) =>
      Promise.resolve(DISCOVERY_ORIGINS.has(originOf(input)) ? idsAnswer() : gateway403()),
    );

    const { error, text } = errorOf(
      await runToolContract(getDataset, {
        domain: 'data.cityofberkeley.info',
        dataset_id: 'zzzz-9999',
      }),
    );

    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data).toMatchObject({
      reason: 'not_found',
      domain: 'data.cityofberkeley.info',
      dataset_id: 'zzzz-9999',
    });
    expect(error.message).toContain('HTTP 403');
    expect(error.data.recovery?.hint).toMatch(/^The ID may belong to a different portal/);
    expect(text).toContain('reason not_found');
    expect(text).toContain('HTTP 403');
    expect(text).not.toContain('Web Page Blocked');
    expect(sodaCalls()).toHaveLength(1);
  });

  it('the dataset resource and socrata_get_dataset agree on the same off-host and same-host answers', async () => {
    fetchSpy.mockImplementation(() => Promise.resolve(opengov()));
    const oxnard = datasetResource.params!.parse({
      domain: 'data.oxnard.org',
      datasetId: 'zzzz-9999',
    });
    await expect(datasetResource.handler(oxnard, createMockContext())).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'unknown_domain', redirectedTo: 'oxnardca.opengov.com' },
    });

    fetchSpy.mockImplementation((input) =>
      Promise.resolve(DISCOVERY_ORIGINS.has(originOf(input)) ? idsAnswer() : json({ columns: [] })),
    );
    const sameHost = datasetResource.params!.parse({
      domain: 'data.cdc.gov',
      datasetId: 'zzzz-9999',
    });
    await expect(datasetResource.handler(sameHost, createMockContext())).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: 'Dataset zzzz-9999 not found on data.cdc.gov.',
      data: { reason: 'not_found', domain: 'data.cdc.gov', dataset_id: 'zzzz-9999' },
    });
    const { error } = errorOf(
      await runToolContract(getDataset, { domain: 'data.cdc.gov', dataset_id: 'zzzz-9999' }),
    );
    expect(error.data.reason).toBe('not_found');
  });

  it('socrata_get_dataset still follows data.sfgov.org → data.sf.gov to a real dataset (regression)', async () => {
    fetchSpy.mockImplementation(() => {
      const res = json({
        id: 'wg3w-h783',
        name: 'Police Department Incident Reports',
        columns: [],
      });
      Object.defineProperty(res, 'url', { value: 'https://data.sf.gov/api/views/wg3w-h783.json' });
      return Promise.resolve(res);
    });

    const result = await runToolContract(getDataset, {
      domain: 'data.sfgov.org',
      dataset_id: 'wg3w-h783',
    });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { name: string }).name).toBe(
      'Police Department Incident Reports',
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('a views record that names another dataset ID is the dataset only from the requested host (#70)', () => {
  /** data.sfgov.org 301 → data.sf.gov, answering with a record whose `id` is another four-by-four. */
  const offHostOtherId = () => {
    const res = json({ id: 'abcd-1234', name: 'Another dataset', columns: [] });
    Object.defineProperty(res, 'url', { value: 'https://data.sf.gov/api/views/wg3w-h783.json' });
    Object.defineProperty(res, 'redirected', { value: true });
    return res;
  };

  it('the dataset resource and socrata_get_dataset both fail an off-host one as unknown_domain on the first attempt', async () => {
    fetchSpy.mockImplementation(() => Promise.resolve(offHostOtherId()));

    const { error, text } = errorOf(
      await runToolContract(getDataset, { domain: 'data.sfgov.org', dataset_id: 'wg3w-h783' }),
    );
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data).toMatchObject({
      reason: 'unknown_domain',
      host: 'data.sfgov.org',
      redirectedTo: 'data.sf.gov',
    });
    expect(error.data.recovery?.hint).toContain('socrata_list_portals');
    expect(text).toContain('reason unknown_domain');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const params = datasetResource.params!.parse({
      domain: 'data.sfgov.org',
      datasetId: 'wg3w-h783',
    });
    await expect(datasetResource.handler(params, createMockContext())).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'unknown_domain', redirectedTo: 'data.sf.gov' },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe('socrata_query_dataset on an asset SODA refuses names the tables it is built on (#74)', () => {
  /** SODA's non-tabular 403 as live for stories (2026-11-08). */
  const refusal = () =>
    json({ error: true, message: 'no row or column access to non-tabular tables' }, 403);

  /** Row requests answer `rows()`; Discovery `?ids=` answers with a record carrying `resource`. */
  function route(rows: () => Response, resource: Record<string, unknown>, domain: string) {
    fetchSpy.mockImplementation((input) =>
      Promise.resolve(
        originOf(input) === DISCOVERY_ORIGIN
          ? json({ results: [{ resource: { id: 'x', ...resource }, metadata: { domain } }] })
          : rows(),
      ),
    );
  }

  const sodaRequests = () =>
    fetchSpy.mock.calls.filter((c) => !DISCOVERY_ORIGINS.has(originOf(c[0])));

  it.each([
    [
      '9hpx-asd8',
      'data.ny.gov',
      ['e52k-ymww'],
      '9hpx-asd8 is a story built on e52k-ymww; query that dataset_id on data.ny.gov, or call socrata_get_dataset with domain "data.ny.gov" and dataset_id "9hpx-asd8" for its portal page URL.',
    ],
    [
      'k356-mc56',
      'data.wa.gov',
      ['qxh8-f4bd'],
      'k356-mc56 is a story built on qxh8-f4bd; query that dataset_id on data.wa.gov, or call socrata_get_dataset with domain "data.wa.gov" and dataset_id "k356-mc56" for its portal page URL.',
    ],
    [
      'jixs-h7uw',
      'datahub.transportation.gov',
      ['ge9b-nbt9', '69qe-yiui', 'tnkn-dmxi', 'pm7p-zhna', 'b55b-fde7'],
      'jixs-h7uw is a story built on ge9b-nbt9, 69qe-yiui, tnkn-dmxi, pm7p-zhna, b55b-fde7; query one of those dataset_ids on datahub.transportation.gov, or call socrata_get_dataset with domain "datahub.transportation.gov" and dataset_id "jixs-h7uw" for its portal page URL.',
    ],
  ])(
    '%s on %s names its parents and socrata_get_dataset on both surfaces, requesting the 403 once',
    async (datasetId, domain, parents, hint) => {
      route(refusal, { type: 'story', parent_fxf: parents }, domain);

      const { error, text } = errorOf(
        await runToolContract(queryDataset, { domain, dataset_id: datasetId, limit: 2 }),
      );

      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data).toMatchObject({
        reason: 'not_tabular',
        host: domain,
        status: 403,
        dataset_id: datasetId,
        asset_type: 'story',
        parent_dataset_ids: parents,
        recovery: { hint },
      });
      expect(error.message).toBe(
        `${datasetId} on ${domain} has no queryable rows: SODA refused row access, and the Discovery catalog lists its asset type as story.`,
      );
      expect(text).toContain(`Recovery: ${hint}`);
      expect(text).toContain('asset type as story');
      expect(sodaRequests()).toHaveLength(1);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    [
      'q5as-kyim',
      'data.ct.gov',
      'story',
      'q5as-kyim is a story. Call socrata_get_dataset with domain "data.ct.gov" and dataset_id "q5as-kyim" for its portal page URL, or find a queryable table with socrata_find_datasets using only: "datasets".',
    ],
    [
      '7ruf-yihe',
      'data.ny.gov',
      'file',
      '7ruf-yihe is a file. Call socrata_get_dataset with domain "data.ny.gov" and dataset_id "7ruf-yihe" for its portal page URL and file download link, or find a queryable table with socrata_find_datasets using only: "datasets".',
    ],
    [
      'c5dk-m6ea',
      'data.cityofnewyork.us',
      'href',
      'c5dk-m6ea is a href. Call socrata_get_dataset with domain "data.cityofnewyork.us" and dataset_id "c5dk-m6ea" for its portal page URL and external links, or find a queryable table with socrata_find_datasets using only: "datasets".',
    ],
    [
      'w3qt-9btr',
      'cos-data.seattle.gov',
      'federated_href',
      'w3qt-9btr is a federated_href. Call socrata_get_dataset with domain "cos-data.seattle.gov" and dataset_id "w3qt-9btr" for its portal page URL and external links, or find a queryable table with socrata_find_datasets using only: "datasets".',
    ],
  ])(
    'points parentless %s (%s) on %s to socrata_get_dataset and only: "datasets" (#89)',
    async (datasetId, domain, type, hint) => {
      route(refusal, { type, parent_fxf: [] }, domain);

      const { error, text } = errorOf(
        await runToolContract(queryDataset, { domain, dataset_id: datasetId }),
      );

      expect(error.data).toMatchObject({
        reason: 'not_tabular',
        asset_type: type,
        recovery: { hint },
      });
      expect(error.data).not.toHaveProperty('parent_dataset_ids');
      expect(error.message).toContain(`asset type as ${type}`);
      expect(text).toContain(`Recovery: ${hint}`);
      expect(text).toContain('socrata_get_dataset');
      expect(text).toContain('only: "datasets"');
      expect(sodaRequests()).toHaveLength(1);
    },
  );

  it('points a file with parent_dataset_ids to both its parent table and socrata_get_dataset (#89)', async () => {
    route(refusal, { type: 'file', parent_fxf: ['aaaa-1111'] }, 'data.ny.gov');

    const { error, text } = errorOf(
      await runToolContract(queryDataset, { domain: 'data.ny.gov', dataset_id: '7ruf-yihe' }),
    );

    const hint =
      '7ruf-yihe is a file built on aaaa-1111; query that dataset_id on data.ny.gov, or call socrata_get_dataset with domain "data.ny.gov" and dataset_id "7ruf-yihe" for its portal page URL and file download link.';
    expect(error.data).toMatchObject({
      reason: 'not_tabular',
      asset_type: 'file',
      parent_dataset_ids: ['aaaa-1111'],
      recovery: { hint },
    });
    expect(text).toContain(`Recovery: ${hint}`);
  });

  it('a map among those parents answers with the table it is built on (tnkn-dmxi)', async () => {
    route(
      () => json([{}, {}], 200, { 'X-SODA2-Fields': '[]', 'X-SODA2-Types': '[]' }),
      { type: 'map', parent_fxf: ['b55b-fde7'] },
      'datahub.transportation.gov',
    );

    const { error } = errorOf(
      await runToolContract(queryDataset, {
        domain: 'datahub.transportation.gov',
        dataset_id: 'tnkn-dmxi',
        limit: 2,
      }),
    );

    expect(error.data.recovery?.hint).toBe(
      'tnkn-dmxi is a map built on b55b-fde7; query that dataset_id on datahub.transportation.gov.',
    );
  });

  it('reports a caller abort during the lookup as cancelled, not as not_tabular', async () => {
    const controller = new AbortController();
    fetchSpy.mockImplementation((input, init) => {
      if (originOf(input) !== DISCOVERY_ORIGIN) return Promise.resolve(refusal());
      controller.abort(new DOMException('Caller cancelled the query', 'AbortError'));
      return hangUntilAborted(input, init);
    });

    const { error, text } = errorOf(
      await runToolContract(
        queryDataset,
        { domain: 'data.ny.gov', dataset_id: '9hpx-asd8' },
        { context: { signal: controller.signal } },
      ),
    );

    // The code alone cannot tell: an aborted call reports RequestCancelled whatever it threw.
    expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(error.message).toContain('Caller cancelled the query');
    expect(text).toContain('Caller cancelled the query');
    expect(text).not.toContain('reason not_tabular');
    expect(text).not.toContain('no queryable rows');
    expect(sodaRequests()).toHaveLength(1);
  });
});

describe('socrata_query_dataset on a map or chart fails not_tabular before any recount or staging (#64)', () => {
  // A canvas is configured, so a field-less page that filled the limit would stage.
  const acquire = vi.fn();

  beforeEach(() => {
    const registerTable = vi.fn().mockResolvedValue({ tableName: 'x', rowCount: 0 });
    acquire.mockReset().mockResolvedValue({ canvasId: 'canvas1234', isNew: true, registerTable });
    setCanvas({ acquire } as unknown as DataCanvas);
  });

  afterEach(() => {
    setCanvas(undefined);
  });

  /** The row endpoint of a map or chart as live: 200, empty field headers, one `{}` per source row. */
  const fieldlessRows = () =>
    json([{}, {}], 200, { 'X-SODA2-Fields': '[]', 'X-SODA2-Types': '[]' });

  /**
   * SODA answers row requests with `page`, the `$query` recount with 1154,
   * and Discovery `?ids=` with a record carrying `resource`.
   */
  function route(page: () => Response, resource: Record<string, unknown>, domain: string) {
    fetchSpy.mockImplementation((input) => {
      const url = new URL(String(input));
      if (url.origin === DISCOVERY_ORIGIN) {
        return Promise.resolve(
          json({ results: [{ resource: { id: 'x', ...resource }, metadata: { domain } }] }),
        );
      }
      return Promise.resolve(url.searchParams.has('$query') ? json([{ n: '1154' }]) : page());
    });
  }

  const sodaRequests = () =>
    fetchSpy.mock.calls
      .map((c) => new URL(String(c[0])))
      .filter((url) => url.origin !== DISCOVERY_ORIGIN);

  it.each([
    [
      'a7mk-8suc',
      'data.nj.gov',
      'map',
      ['t6tk-mr48'],
      'a7mk-8suc is a map built on t6tk-mr48; query that dataset_id on data.nj.gov.',
    ],
    [
      'dfnk-7re6',
      'data.cityofchicago.org',
      'map',
      ['x2n5-8w5q'],
      'dfnk-7re6 is a map built on x2n5-8w5q; query that dataset_id on data.cityofchicago.org.',
    ],
    [
      'egkx-k86t',
      'data.cdc.gov',
      'chart',
      ['kh8y-3es6'],
      'egkx-k86t is a chart built on kh8y-3es6; query that dataset_id on data.cdc.gov.',
    ],
    [
      'jwm6-8ydu',
      'data.montgomerycountymd.gov',
      'map',
      ['5pue-gfbe', '59qn-t8y9'],
      'jwm6-8ydu is a map built on 5pue-gfbe, 59qn-t8y9; query one of those dataset_ids on data.montgomerycountymd.gov.',
    ],
  ])(
    '%s on %s names its parents on both surfaces, with no recount or staging request',
    async (datasetId, domain, type, parents, hint) => {
      route(fieldlessRows, { type, parent_fxf: parents }, domain);

      const { error, text } = errorOf(
        await runToolContract(queryDataset, { domain, dataset_id: datasetId, limit: 2 }),
      );

      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data).toMatchObject({
        reason: 'not_tabular',
        host: domain,
        dataset_id: datasetId,
        asset_type: type,
        parent_dataset_ids: parents,
        recovery: { hint },
      });
      expect(text).toContain(`Recovery: ${hint}`);
      expect(text).toContain(`asset type as ${type}`);
      expect(text).toContain('reason not_tabular');
      // One row request, one Discovery lookup: no recount, no staging copy, no canvas.
      expect(sodaRequests()).toHaveLength(1);
      expect(sodaRequests()[0]?.searchParams.has('$query')).toBe(false);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(acquire).not.toHaveBeenCalled();
    },
  );

  it('keeps the declared only: "datasets" recovery when the catalog lists no parent', async () => {
    route(fieldlessRows, { type: 'chart', parent_fxf: [] }, 'data.cdc.gov');

    const { error, text } = errorOf(
      await runToolContract(queryDataset, {
        domain: 'data.cdc.gov',
        dataset_id: 'egkx-k86t',
        limit: 2,
      }),
    );

    expect(error.data.reason).toBe('not_tabular');
    expect(error.data.asset_type).toBe('chart');
    expect(error.data).not.toHaveProperty('parent_dataset_ids');
    expect(error.data.recovery?.hint).toContain('only: "datasets"');
    expect(text).toContain('only: "datasets"');
    expect(acquire).not.toHaveBeenCalled();
  });

  describe('responses that keep today’s handling (characterization)', () => {
    it('count(*) on the map returns its one row', async () => {
      route(
        () =>
          json([{ n: '1154' }], 200, { 'X-SODA2-Fields': '["n"]', 'X-SODA2-Types': '["number"]' }),
        {},
        'data.nj.gov',
      );

      const result = await runToolContract(queryDataset, {
        domain: 'data.nj.gov',
        dataset_id: 'a7mk-8suc',
        select: 'count(*) as n',
      });

      expect(result.isError).toBeFalsy();
      expect((result.structuredContent as { rows: unknown[] }).rows).toEqual([{ n: '1154' }]);
      expect(contentText(result)).toContain('| 1154 |');
    });

    it('an all-null projection returns its {} rows as data', async () => {
      route(
        () =>
          json([{}, {}], 200, {
            'X-SODA2-Fields': '["location"]',
            'X-SODA2-Types': '["location"]',
          }),
        {},
        'data.cityofchicago.org',
      );

      const result = await runToolContract(queryDataset, {
        domain: 'data.cityofchicago.org',
        dataset_id: 'ijzp-q8t2',
        select: 'location',
        where: 'location IS NULL',
        limit: 2,
      });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ rows: [{}, {}], row_count: 2 });
    });

    it('a zero-match where on a real table returns an empty success', async () => {
      route(
        () =>
          json([], 200, {
            'X-SODA2-Fields': '["id","primary_type"]',
            'X-SODA2-Types': '["number","text"]',
          }),
        {},
        'data.cityofchicago.org',
      );

      const result = await runToolContract(queryDataset, {
        domain: 'data.cityofchicago.org',
        dataset_id: 'ijzp-q8t2',
        where: 'id=-1',
      });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ rows: [], row_count: 0 });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });
});

describe('European Discovery catalog recovery and Discovery 404 gate (#90)', () => {
  it('points at opendata.rdw.nl on both surfaces when an EU dataset ID is queried on a US portal', async () => {
    fetchSpy.mockImplementation((input) => {
      const origin = originOf(input);
      if (origin === DISCOVERY_ORIGIN) return Promise.resolve(idsAnswer());
      if (origin === EU_DISCOVERY_ORIGIN) return Promise.resolve(idsAnswer('opendata.rdw.nl'));
      return Promise.resolve(json({ error: true, message: 'Not found' }, 404));
    });

    const { error, text } = errorOf(
      await runToolContract(getDataset, { domain: 'data.seattle.gov', dataset_id: 'm9d7-ebf2' }),
    );

    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data).toMatchObject({
      reason: 'not_found',
      domain: 'data.seattle.gov',
      dataset_id: 'm9d7-ebf2',
      found_on_domain: 'opendata.rdw.nl',
    });
    expect(error.data.recovery?.hint).toContain('opendata.rdw.nl');
    expect(text).toContain('opendata.rdw.nl');
    expect(text).toContain('reason not_found');
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('hits both US and EU before returning unknown_domain on socrata_find_datasets', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(json({ error: 'Domain not found: not-a-socrata-portal.invalid' }, 404)),
    );

    const { error, text } = errorOf(
      await runToolContract(findDatasets, { domain: 'not-a-socrata-portal.invalid' }),
    );

    expect(error.data.reason).toBe('unknown_domain');
    expect(text).toContain('reason unknown_domain');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(originOf(fetchSpy.mock.calls[0]?.[0])).toBe(DISCOVERY_ORIGIN);
    expect(originOf(fetchSpy.mock.calls[1]?.[0])).toBe(EU_DISCOVERY_ORIGIN);
  });

  it('does not classify a generic Discovery 404 as unknown_domain and never retries EU', async () => {
    fetchSpy.mockImplementation(() => Promise.resolve(json({ error: 'Not found' }, 404)));

    const { error } = errorOf(
      await runToolContract(findDatasets, { domain: 'opendata.rdw.nl', query: 'voertuigen' }),
    );

    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data.reason).toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(originOf(fetchSpy.mock.calls[0]?.[0])).toBe(DISCOVERY_ORIGIN);
  });

  it('surfaces EU not_tabular parent_dataset_ids recovery on both surfaces after empty US 200', async () => {
    fetchSpy.mockImplementation((input) => {
      const origin = originOf(input);
      if (origin === DISCOVERY_ORIGIN) return Promise.resolve(idsAnswer());
      if (origin === EU_DISCOVERY_ORIGIN) {
        return Promise.resolve(
          json({
            results: [
              {
                resource: { id: 'eu01-map1', type: 'map', parent_fxf: ['m9d7-ebf2'] },
                metadata: { domain: 'opendata.rdw.nl' },
              },
            ],
            resultSetSize: 1,
          }),
        );
      }
      return Promise.resolve(
        json({ error: true, message: 'no row or column access to non-tabular tables' }, 403),
      );
    });

    const { error, text } = errorOf(
      await runToolContract(queryDataset, { domain: 'opendata.rdw.nl', dataset_id: 'eu01-map1' }),
    );

    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toMatchObject({
      reason: 'not_tabular',
      dataset_id: 'eu01-map1',
      asset_type: 'map',
      parent_dataset_ids: ['m9d7-ebf2'],
      recovery: {
        hint: 'eu01-map1 is a map built on m9d7-ebf2; query that dataset_id on opendata.rdw.nl.',
      },
    });
    expect(text).toContain('m9d7-ebf2');
    expect(text).toContain('asset type as map');
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });
});
