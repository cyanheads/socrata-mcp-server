/**
 * @fileoverview End-to-end spill tests over a real DuckDB DataCanvas (the
 * CANVAS_PROVIDER_TYPE=duckdb path): the real SocrataService behind a fetch
 * fake that answers like SODA — X-SODA2-Fields / X-SODA2-Types headers
 * included — feeding socrata_query_dataset, then socrata_dataframe_describe and
 * socrata_dataframe_query against the staged table.
 * @module tests/tools/query-dataset.canvas.test
 */

import { createCanvasService, type DataCanvas } from '@cyanheads/mcp-ts-core/canvas';
import { parseConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createMockContext,
  type FetchMockHarness,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { requestContextService } from '@cyanheads/mcp-ts-core/utils';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { dataframeDescribe } from '@/mcp-server/tools/definitions/dataframe-describe.tool.js';
import { dataframeQuery } from '@/mcp-server/tools/definitions/dataframe-query.tool.js';
import { queryDataset } from '@/mcp-server/tools/definitions/query-dataset.tool.js';
import { setCanvas } from '@/services/canvas-accessor.js';
import { initSocrataService } from '@/services/socrata/socrata-service.js';
import { contentText } from './content-text.js';

/**
 * 150 Chicago-shaped rows as SODA 2.1 returns them: numbers as strings, booleans
 * as JSON booleans, null-valued keys omitted — `latitude` is null in the first
 * 100 rows, so a 100-row sniff never sees it.
 */
const CRIMES = Array.from({ length: 150 }, (_, i) => ({
  id: String(i + 1),
  primary_type: i % 2 === 0 ? 'HOMICIDE' : 'THEFT',
  year: String(2015 + (i % 10)),
  date: `2025-01-02T03:04:${String(i % 60).padStart(2, '0')}.000`,
  arrest: i % 3 === 0,
  ...(i >= 100 ? { latitude: String(41.8 + i / 1000) } : {}),
}));

const UNIQUE_ORDER_PAGING =
  'Keep one unique order across offset pages (tie-break with :id for plain rows where available, all grouping expressions for grouped queries, or all distinct projected values for SELECT DISTINCT; restart at offset 0 if adding or changing order, and note live updates can still shift pages).';

const CRIME_HEADERS = {
  'X-SODA2-Fields': '["id","primary_type","year","date","arrest","latitude"]',
  'X-SODA2-Types': '["number","text","number","floating_timestamp","boolean","number"]',
};

let fetchMock: FetchMockHarness;
let canvas: DataCanvas;

/** The `$query` recount's answer: `rows` is the whole result the query matches. */
const recountOf = (rows: unknown[]) => Response.json([{ n: String(rows.length) }]);

/**
 * Answer every SODA resource request: the `$query` recount with the total,
 * any other request with the `$offset`/`$limit` slice of `rows` and `headers`.
 */
function serveSoda(
  rows: Record<string, unknown>[],
  headers: Record<string, string>,
  datasetId = 'ijzp-q8t2',
) {
  fetchMock = createFetchMock([
    {
      match: (request) => new URL(request.url).pathname === `/resource/${datasetId}.json`,
      respond: (request) => {
        const params = new URL(request.url).searchParams;
        if (params.has('$query')) return recountOf(rows);
        const offset = Number(params.get('$offset') ?? 0);
        const limit = Number(params.get('$limit'));
        return Response.json(rows.slice(offset, offset + limit), { headers });
      },
    },
  ]);
  fetchMock.install();
}

/**
 * Answer the main query from `rows`, the `$query` recount with `recount` (their
 * total by default), and every later request — the staging copy — with `staging`.
 */
function serveWithStaging(
  rows: Record<string, unknown>[],
  staging: (request: Request) => Promise<Response> | Response,
  recount: (request: Request) => Promise<Response> | Response = () => recountOf(rows),
) {
  let answered = 0;
  fetchMock = createFetchMock([
    {
      match: (request) => new URL(request.url).pathname === '/resource/ijzp-q8t2.json',
      respond: (request) => {
        const params = new URL(request.url).searchParams;
        if (params.has('$query')) return recount(request);
        if (answered++ > 0) return staging(request);
        return Response.json(rows.slice(0, Number(params.get('$limit'))), {
          headers: CRIME_HEADERS,
        });
      },
    },
  ]);
  fetchMock.install();
}

/** Recorded `/api/views/*` requests from the active fetch mock. */
const viewsCalls = () =>
  fetchMock.calls.filter((c) => new URL(c.request.url).pathname.startsWith('/api/views/'));

/** Answer headerless `/resource/<id>.json` pages + recount, and `/api/views/<id>.json` via `viewsResponder`. */
function serveHeaderlessWithViews(
  rows: Record<string, unknown>[],
  viewsResponder: (request: Request) => Promise<Response> | Response,
  datasetId = 'fdpt-nzk4',
) {
  fetchMock = createFetchMock([
    {
      match: (request) => new URL(request.url).pathname === `/resource/${datasetId}.json`,
      respond: (request) => {
        const params = new URL(request.url).searchParams;
        if (params.has('$query')) return recountOf(rows);
        const offset = Number(params.get('$offset') ?? 0);
        const limit = Number(params.get('$limit'));
        return Response.json(rows.slice(offset, offset + limit));
      },
    },
    {
      match: (request) => new URL(request.url).pathname === `/api/views/${datasetId}.json`,
      respond: viewsResponder,
    },
  ]);
  fetchMock.install();
}

/** Never answer: reject only when the request's signal aborts. */
function hang(request: Request): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const { signal } = request;
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

/** Run socrata_query_dataset and return its output plus the context it ran under. */
async function spill(args: Record<string, unknown>) {
  const ctx = createMockContext({ errors: queryDataset.errors });
  const result = await queryDataset.handler(
    queryDataset.input.parse({
      domain: 'data.cityofchicago.org',
      dataset_id: 'ijzp-q8t2',
      ...args,
    }),
    ctx,
  );
  return { result, ctx };
}

/** Column name → DuckDB type, as socrata_dataframe_describe reports it. */
async function describeTypes(canvasId: string) {
  const described = await dataframeDescribe.handler(
    dataframeDescribe.input.parse({ canvas_id: canvasId }),
    createMockContext({ errors: dataframeDescribe.errors }),
  );
  return Object.fromEntries(described.tables[0]!.columns.map((c) => [c.name, c.type]));
}

/** Run SQL through socrata_dataframe_query. */
function sql(canvasId: string, statement: string) {
  return dataframeQuery.handler(
    dataframeQuery.input.parse({ canvas_id: canvasId, sql: statement }),
    createMockContext({ errors: dataframeQuery.errors }),
  );
}

beforeAll(async () => {
  initSocrataService();
  const created = createCanvasService(parseConfig({ CANVAS_PROVIDER_TYPE: 'duckdb' }));
  if (!created) throw new Error('CANVAS_PROVIDER_TYPE=duckdb did not produce a canvas.');
  canvas = created;
  setCanvas(canvas);
  // Load the native DuckDB provider during suite setup, outside the first query.
  const ctx = createMockContext();
  const instance = await canvas.acquire(undefined, ctx);
  await instance.query('SELECT 1');
  await canvas.drop(instance.canvasId, ctx);
});

afterEach(() => {
  fetchMock.restore();
});

afterAll(async () => {
  setCanvas(undefined);
  await canvas.shutdown(requestContextService.createRequestContext({ operation: 'test' }));
});

describe('socrata_query_dataset spill on a DuckDB canvas', () => {
  it('stages a second page after a nonzero offset under the digit prefix (#44)', async () => {
    serveSoda(
      Array.from({ length: 5002 }, (_, i) => ({ id: String(i + 1) })),
      { 'X-SODA2-Fields': '["id"]', 'X-SODA2-Types': '["number"]' },
      '43nn-pn8j',
    );
    const { result } = await spill({ dataset_id: '43nn-pn8j', offset: 1, limit: 1 });
    expect(result.rows).toEqual([{ id: '2' }]);
    expect(result.canvas_row_count).toBe(5001);
    const bounds = await sql(
      result.canvas_id!,
      `SELECT min(id) as lo, max(id) as hi, count(*) as n FROM t_43nn_pn8j_rows`,
    );
    expect(bounds.rows[0]).toEqual({ lo: 2, hi: 5002, n: '5001' });
  });
  it.each([
    ['43nn-pn8j', 't_43nn_pn8j_rows'],
    ['ijzp-q8t2', 'ijzp_q8t2_rows'],
  ])(
    'stages %s with a stable valid name and preserves system-field projection (#44)',
    async (datasetId, tableName) => {
      const rows = [
        { id: '1', ':@computed_region_x': '9' },
        { id: '2', ':@computed_region_x': '8' },
      ];
      serveSoda(
        rows,
        {
          'X-SODA2-Fields': '["id",":@computed_region_x"]',
          'X-SODA2-Types': '["number","number"]',
        },
        datasetId,
      );
      const { result } = await spill({ dataset_id: datasetId, limit: 1 });
      expect(result.table_name).toBe(tableName);
      expect(result.rows).toEqual([rows[0]]);
      expect(result.canvas_row_count).toBe(2);
      expect(await describeTypes(result.canvas_id!)).toEqual({ id: 'DOUBLE' });
      const counted = await sql(result.canvas_id!, `SELECT count(*) as n FROM ${tableName}`);
      expect(String(counted.rows[0]!.n)).toBe('2');
      const text = queryDataset.format!(result)
        .map((c) => ('text' in c ? c.text : ''))
        .join('\n');
      expect(text).toContain(tableName);
      expect(text).toContain(':@computed_region_x');
    },
  );
  it('spills neither a below-limit page nor an offset past the end, which names the count (#52)', async () => {
    serveSoda([{ id: '1' }], { 'X-SODA2-Fields': '["id"]', 'X-SODA2-Types': '["number"]' });
    const full = await spill({ limit: 2 });
    expect(full.result.rows).toEqual([{ id: '1' }]);
    expect(full.result.canvas_id).toBeUndefined();
    const empty = await spill({ limit: 1, offset: 2 });
    expect(empty.result.rows).toEqual([]);
    expect(empty.result.canvas_id).toBeUndefined();
    expect(empty.result.total_count).toBe(1);
    expect(getEnrichment(empty.ctx).notice).toBe(
      `The offset 2 is past the end of the 1 matching row. Page with an offset below 1. ${UNIQUE_ORDER_PAGING}`,
    );
  });
  it('stages SODA number columns as DOUBLE, so numeric comparisons need no cast (#25)', async () => {
    serveSoda(CRIMES, CRIME_HEADERS);
    const { result } = await spill({ limit: 2 });

    expect(result.canvas_row_count).toBe(150);
    expect(await describeTypes(result.canvas_id!)).toEqual({
      id: 'DOUBLE',
      primary_type: 'VARCHAR',
      year: 'DOUBLE',
      date: 'VARCHAR',
      arrest: 'BOOLEAN',
      latitude: 'DOUBLE',
    });
    const recent = await sql(
      result.canvas_id!,
      `SELECT count(*) AS n FROM ${result.table_name} WHERE year > 2020`,
    );
    expect(String(recent.rows[0]!.n)).toBe(
      String(CRIMES.filter((r) => Number(r.year) > 2020).length),
    );
    // Inline rows keep the SODA strings.
    expect(result.rows[0]).toMatchObject({ id: '1', year: '2015' });
  });

  it('keeps a column null in the first 100 staged rows (#25)', async () => {
    serveSoda(CRIMES, CRIME_HEADERS);
    const { result } = await spill({ limit: 2 });

    const counted = await sql(
      result.canvas_id!,
      `SELECT count(latitude) AS c FROM ${result.table_name}`,
    );
    expect(String(counted.rows[0]!.c)).toBe('50');
  });

  it('leaves floating timestamps VARCHAR: a numeric compare fails, a CAST keeps wall-clock time (#25)', async () => {
    serveSoda(CRIMES, CRIME_HEADERS);
    const { result } = await spill({ limit: 2 });

    await expect(
      sql(result.canvas_id!, `SELECT count(*) FROM ${result.table_name} WHERE date > 2020`),
    ).rejects.toMatchObject({ data: { reason: 'invalid_sql' } });
    const cast = await sql(
      result.canvas_id!,
      `SELECT CAST(date AS TIMESTAMP) AS ts FROM ${result.table_name} WHERE id = 1`,
    );
    expect(cast.rows[0]!.ts).toBe('2025-01-02 03:04:00');
  });

  it('stages a number-typed aggregate alias as DOUBLE (#25)', async () => {
    const groups = Array.from({ length: 30 }, (_, i) => ({
      primary_type: `TYPE_${i}`,
      n: String(1000 - i),
    }));
    serveSoda(groups, {
      'X-SODA2-Fields': '["primary_type","n"]',
      'X-SODA2-Types': '["text","number"]',
    });
    const { result } = await spill({
      select: 'primary_type, count(*) as n',
      group: 'primary_type',
      limit: 5,
    });

    expect(await describeTypes(result.canvas_id!)).toEqual({
      primary_type: 'VARCHAR',
      n: 'DOUBLE',
    });
    const top = await sql(
      result.canvas_id!,
      `SELECT sum(n) AS total FROM ${result.table_name} WHERE n > 990`,
    );
    expect(top.rows[0]!.total).toBe(groups.slice(0, 10).reduce((s, g) => s + Number(g.n), 0));
  });

  it('falls back to inferred types with a warning when the type headers are missing (#25)', async () => {
    serveSoda(CRIMES, { 'X-SODA2-Fields': CRIME_HEADERS['X-SODA2-Fields'] });
    const { result, ctx } = await spill({ limit: 2 });

    expect(result.canvas_row_count).toBe(150);
    expect((await describeTypes(result.canvas_id!)).year).toBe('VARCHAR');
    const log = ctx.log as MockContextLogger;
    expect(log.calls.some((c) => c.level === 'warning' && /X-SODA2/.test(c.msg))).toBe(true);
  });

  it('names the staged table so the first SQL call against it succeeds (#30)', async () => {
    serveSoda(CRIMES, CRIME_HEADERS);
    const { result, ctx } = await spill({ limit: 1 });

    expect(result.rows).toHaveLength(1);
    expect(result.table_name).toBe('ijzp_q8t2_rows');
    expect(String(getEnrichment(ctx).notice)).toContain(`as table "${result.table_name}"`);
    const counted = await sql(result.canvas_id!, `SELECT count(*) AS n FROM ${result.table_name}`);
    expect(String(counted.rows[0]!.n)).toBe('150');
  });
});

describe('socrata_query_dataset staging: one bounded SODA request (#51)', () => {
  it.each([
    [6, 300000, 300000],
    [7, 300000, 285714],
    [39, 300000, 51282],
    [40, 300000, 50000],
    [41, 300000, 50000],
    [7, 100000, 100000],
    [undefined, 300000, 50000],
    ['["id",null]', 300000, 50000],
    ['broken', 49999, 49999],
    [6, 1, 1],
  ] as const)(
    'uses page width %s for stage_limit %i, staging up to %i rows (#99)',
    async (width, requested, cap) => {
      const fields = typeof width === 'number' ? JSON.stringify(Array(width).fill('id')) : width;
      serveSoda(CRIMES, fields ? { 'X-SODA2-Fields': fields } : {});
      const result = await runToolContract(queryDataset, {
        domain: 'data.cityofchicago.org',
        dataset_id: 'ijzp-q8t2',
        select: 'id, year',
        limit: 5,
        offset: 2,
        stage_limit: requested,
      });
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc).toMatchObject({
        canvas_stage_limit: cap,
        row_count: 5,
        total_count: 150,
        canvas_offset: 2,
        canvas_row_count: cap === 1 ? 1 : 148,
      });
      expect(fetchMock.calls).toHaveLength(3);
      expect(new URL(fetchMock.calls[2]!.request.url).searchParams.get('$limit')).toBe(String(cap));
      const text = contentText(result);
      expect(text).toContain(`up to ${cap.toLocaleString()} ${cap === 1 ? 'row' : 'rows'}`);
      expect(text).toContain(cap === 1 ? '1 row staged' : '148 rows staged');
      for (const surface of [String(sc.notice), text]) {
        expect(surface.includes('Reduced stage_limit')).toBe(cap < requested);
        if (cap < requested)
          expect(surface).toContain(`Reduced stage_limit from 300,000 to ${cap.toLocaleString()}`);
      }
    },
  );

  it('keeps search, offset and order on the default staged copy and SEARCH on the recount', async () => {
    serveSoda(CRIMES, CRIME_HEADERS);
    const { result } = await spill({ limit: 1, offset: 2, order: 'id', search: 'Café' });
    expect(result.canvas_row_count).toBe(148);
    const params = fetchMock.calls.map(({ request }) => new URL(request.url).searchParams);
    expect(params).toHaveLength(3);
    expect(params[1]?.get('$query')).toContain("SEARCH 'Café'");
    expect(Object.fromEntries(params[2]!)).toMatchObject({
      $q: 'Café',
      $offset: '2',
      $order: 'id',
      $limit: '50000',
    });
  });

  it('stages every matching row once under a non-unique order, in one request', async () => {
    // 12,000 rows over three primary_type values. As on SODA, each request
    // breaks ties its own way, so 5,000-row pages under order=primary_type overlap.
    const types = ['ARSON', 'BATTERY', 'THEFT'];
    const rows = Array.from({ length: 12_000 }, (_, i) => ({
      id: String(i + 1),
      primary_type: types[i % 3]!,
    }));
    let answered = 0;
    fetchMock = createFetchMock([
      {
        match: (request) => new URL(request.url).pathname === '/resource/ijzp-q8t2.json',
        respond: (request) => {
          const params = new URL(request.url).searchParams;
          if (params.has('$query')) return recountOf(rows);
          const tieOrder = answered++ % 2 === 0 ? 1 : -1;
          const ordered = rows.toSorted(
            (a, b) =>
              a.primary_type.localeCompare(b.primary_type) ||
              tieOrder * (Number(a.id) - Number(b.id)),
          );
          const offset = Number(params.get('$offset') ?? 0);
          return Response.json(ordered.slice(offset, offset + Number(params.get('$limit'))), {
            headers: {
              'X-SODA2-Fields': '["id","primary_type"]',
              'X-SODA2-Types': '["number","text"]',
            },
          });
        },
      },
    ]);
    fetchMock.install();

    const { result } = await spill({ select: 'id, primary_type', order: 'primary_type', limit: 5 });

    expect(result.canvas_row_count).toBe(12_000);
    const counted = await sql(
      result.canvas_id!,
      `SELECT count(*) AS n, count(DISTINCT id) AS ids FROM ${result.table_name}`,
    );
    expect(String(counted.rows[0]!.n)).toBe('12000');
    expect(String(counted.rows[0]!.ids)).toBe('12000');
    // Main query, recount, and exactly one staging request: the caller's clauses, $limit 50,000, no tiebreaker.
    const staging = fetchMock.calls
      .map((c) => new URL(c.request.url).searchParams)
      .filter((p) => !p.has('$query'))
      .slice(1);
    expect(staging.map((p) => Object.fromEntries(p))).toEqual([
      { $select: 'id, primary_type', $order: 'primary_type', $limit: '50000' },
    ]);
  });

  it('sends the caller offset on the one staging request', async () => {
    serveWithStaging(CRIMES, (request) => {
      const params = new URL(request.url).searchParams;
      return Response.json(CRIMES.slice(Number(params.get('$offset') ?? 0)), {
        headers: CRIME_HEADERS,
      });
    });

    const { result } = await spill({ offset: 30, limit: 2 });

    expect(result.canvas_row_count).toBe(120);
    const staged = fetchMock.calls.map((c) => new URL(c.request.url).searchParams).at(-1)!;
    expect(staged.get('$offset')).toBe('30');
    expect(staged.get('$limit')).toBe('50000');
  });

  it('returns the inline page with the time-bound notice and no canvas_id when staging outlasts the deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      serveWithStaging(CRIMES, hang);

      const pending = runToolContract(queryDataset, {
        domain: 'data.cityofchicago.org',
        dataset_id: 'ijzp-q8t2',
        limit: 2,
      });
      // Main query and recount answer at once; the staging request then hangs.
      await vi.waitFor(() => expect(fetchMock.calls).toHaveLength(3));
      await vi.advanceTimersByTimeAsync(50_000);
      const result = await pending;

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.rows).toHaveLength(2);
      expect(structured.canvas_id).toBeUndefined();
      expect(structured.table_name).toBeUndefined();
      const notStaged =
        "The matching rows were not staged on the canvas within the call's 50-second time limit; a narrower where, or no order, stages faster.";
      expect(String(structured.notice)).toContain(notStaged);
      const text = contentText(result);
      expect(text).toContain(notStaged);
      // Main query, recount, and the one staging request the deadline cut.
      expect(fetchMock.calls).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('names the failure class when the staging request fails, and keeps the inline page', async () => {
    // A Retry-After past the retry cap fails at once as rate_limited.
    serveWithStaging(
      CRIMES,
      () => new Response(null, { status: 429, headers: { 'Retry-After': '120' } }),
    );

    const { result, ctx } = await spill({ limit: 2 });

    expect(result.rows).toHaveLength(2);
    expect(result.canvas_id).toBeUndefined();
    expect(String(getEnrichment(ctx).notice)).toContain(
      'The matching rows were not staged on the canvas (rate_limited).',
    );
  });

  it('fails the call as cancelled when the caller aborts during staging', async () => {
    const controller = new AbortController();
    const cancellation = new DOMException('Caller cancelled the query', 'AbortError');
    serveWithStaging(CRIMES, (request) => {
      controller.abort(cancellation);
      return hang(request);
    });

    await expect(
      queryDataset.handler(
        queryDataset.input.parse({
          domain: 'data.cityofchicago.org',
          dataset_id: 'ijzp-q8t2',
          limit: 2,
        }),
        createMockContext({ errors: queryDataset.errors, signal: controller.signal }),
      ),
    ).rejects.toBe(cancellation);
  });
});

describe('socrata_query_dataset recount through the real service (#50, #52)', () => {
  it('stages beyond a widened page from the original offset only when more rows match', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    fetchMock = createFetchMock([
      {
        match: (request) => new URL(request.url).pathname === '/resource/ijzp-q8t2.json',
        respond: (request) => {
          const params = new URL(request.url).searchParams;
          if (params.get('$limit') === '2') return hang(request);
          return Response.json(CRIMES.slice(Number(params.get('$offset'))), {
            headers: CRIME_HEADERS,
          });
        },
      },
    ]);
    fetchMock.install();
    try {
      const query = (offset: number) =>
        runToolContract(queryDataset, {
          domain: 'data.cityofchicago.org',
          dataset_id: 'ijzp-q8t2',
          order: 'id',
          limit: 2,
          offset,
        });
      const last = query(148);
      await vi.advanceTimersByTimeAsync(5_000);
      const end = await last;
      expect(end.structuredContent).toMatchObject({ row_count: 2, total_count: 150 });
      expect(end.structuredContent).not.toHaveProperty('canvas_id');
      expect(contentText(end)).not.toContain('rows staged');
      const previous = query(146);
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await previous;
      expect(result.structuredContent).toMatchObject({
        row_count: 2,
        total_count: 150,
        canvas_offset: 146,
        canvas_row_count: 4,
        truncated: true,
      });
      expect(contentText(result)).toContain('4 rows staged');
      expect(
        fetchMock.calls.map(({ request }) => new URL(request.url).searchParams.get('$limit')),
      ).toEqual(['2', '5000', '2', '5000', '50000']);
    } finally {
      vi.useRealTimers();
    }
  });

  /** The recount requests the call sent. */
  const recounts = () =>
    fetchMock.calls.map((c) => new URL(c.request.url).searchParams).filter((p) => p.has('$query'));

  it('reports a distinct select’s distinct count, not the source rows, and stages it (#50 repro 1)', async () => {
    const boros = ['Bronx', 'Brooklyn', 'Manhattan', 'Queens', 'Staten Island', '0'].map(
      (boro) => ({ boro }),
    );
    serveSoda(boros, { 'X-SODA2-Fields': '["boro"]', 'X-SODA2-Types': '["text"]' }, '43nn-pn8j');

    const result = await runToolContract(queryDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: '43nn-pn8j',
      select: 'distinct boro',
      limit: 3,
    });

    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.total_count).toBe(6);
    expect(sc.truncated).toBe(true);
    expect(sc.canvas_row_count).toBe(6);
    expect(String(sc.notice)).toMatch(
      /^Rows filled the limit — more rows may match \(exact count in total_count\)\. Staged 6 rows/,
    );
    expect(contentText(result)).toContain('_Total matching rows: 6 — ');
    expect(recounts().map((p) => Object.fromEntries(p))).toEqual([
      { $query: 'SELECT distinct boro |> SELECT count(*) AS n' },
    ]);
  });

  it('reports no total, truncation, notice, or spill when the count equals the page (#50 repro 2)', async () => {
    serveSoda([{ n: '294578' }], { 'X-SODA2-Fields': '["n"]', 'X-SODA2-Types': '["number"]' });

    const result = await runToolContract(queryDataset, {
      domain: 'data.cityofchicago.org',
      dataset_id: 'ijzp-q8t2',
      select: 'count(*) as n',
      limit: 1,
    });

    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.rows).toEqual([{ n: '294578' }]);
    for (const key of ['total_count', 'truncated', 'notice', 'canvas_id', 'table_name']) {
      expect(sc).not.toHaveProperty(key);
    }
    expect(contentText(result)).not.toContain('Rows filled the limit');
    // The main query and the recount; no staging request.
    expect(fetchMock.calls).toHaveLength(2);
  });

  it('cuts a hung recount at 15 s; the query succeeds without total_count or the exact-count claim', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    setCanvas(undefined);
    try {
      // When the recount was sent, on the fake clock: vi.waitFor advances it while polling.
      let recountSentAt = 0;
      serveWithStaging(
        CRIMES,
        () => Response.json([]),
        (request) => {
          recountSentAt = Date.now();
          return hang(request);
        },
      );

      let settled = false;
      const pending = runToolContract(queryDataset, {
        domain: 'data.cityofchicago.org',
        dataset_id: 'ijzp-q8t2',
        limit: 2,
      }).finally(() => {
        settled = true;
      });
      await vi.waitFor(() => expect(fetchMock.calls).toHaveLength(2));
      await vi.advanceTimersByTimeAsync(14_999 - (Date.now() - recountSentAt));
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;

      expect(result.isError).toBeFalsy();
      const notice = `Rows filled the limit — more rows may match. Page with offset or raise limit (max 5000). ${UNIQUE_ORDER_PAGING}`;
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc.rows).toHaveLength(2);
      expect(sc).not.toHaveProperty('total_count');
      expect(sc.truncated).toBe(true);
      expect(sc.notice).toBe(notice);
      expect(contentText(result)).toContain(`> ${notice}`);
      expect(contentText(result)).not.toContain('total_count');
      expect(fetchMock.calls).toHaveLength(2);
    } finally {
      setCanvas(canvas);
      vi.useRealTimers();
    }
  });

  it('fails the call as cancelled when the caller aborts during the recount', async () => {
    const controller = new AbortController();
    serveWithStaging(CRIMES, hang, (request) => {
      controller.abort(new DOMException('Caller cancelled the recount', 'AbortError'));
      return hang(request);
    });

    const result = await runToolContract(
      queryDataset,
      { domain: 'data.cityofchicago.org', dataset_id: 'ijzp-q8t2', limit: 2 },
      { context: { signal: controller.signal } },
    );

    expect(result.isError).toBe(true);
    const { error } = result.structuredContent as { error: { code: number; message: string } };
    expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(error.message).toContain('Caller cancelled the recount');
    expect(contentText(result)).toContain('Caller cancelled the recount');
    // The main query and the recount; nothing staged.
    expect(fetchMock.calls).toHaveLength(2);
  });
});

describe('socrata_query_dataset table naming on one canvas (#58)', () => {
  /** Homicide extracts by year, as SODA answers them: the where clause picks the year. */
  const EXTRACTS: Record<string, Record<string, unknown>[]> = {
    '2026': Array.from({ length: 7 }, (_, i) => ({ id: String(i + 1), district: '011' })),
    '2025': Array.from({ length: 9 }, (_, i) => ({ id: String(i + 100), district: '007' })),
  };

  /** Answer the main query, the recount, and the staging copy from the year's extract. */
  function serveExtracts() {
    fetchMock = createFetchMock([
      {
        match: (request) => new URL(request.url).pathname === '/resource/ijzp-q8t2.json',
        respond: (request) => {
          const params = new URL(request.url).searchParams;
          const clause = params.get('$query') ?? params.get('$where') ?? '';
          const rows = EXTRACTS[/year=(\d{4})/.exec(clause)?.[1] ?? ''] ?? [];
          if (params.has('$query')) return recountOf(rows);
          const offset = Number(params.get('$offset') ?? 0);
          return Response.json(rows.slice(offset, offset + Number(params.get('$limit'))), {
            headers: {
              'X-SODA2-Fields': '["id","district"]',
              'X-SODA2-Types': '["number","text"]',
            },
          });
        },
      },
    ]);
    fetchMock.install();
  }

  /** One year's extract on a one-row page, which stages the whole match. */
  const extract = (year: string, extra: Record<string, unknown> = {}) =>
    spill({ where: `primary_type='HOMICIDE' AND year=${year}`, limit: 1, ...extra });

  /** Table name → row count, as socrata_dataframe_describe lists the canvas. */
  async function tableCounts(canvasId: string) {
    const described = await dataframeDescribe.handler(
      dataframeDescribe.input.parse({ canvas_id: canvasId }),
      createMockContext({ errors: dataframeDescribe.errors }),
    );
    return Object.fromEntries(described.tables.map((t) => [t.table_id, t.row_count]));
  }

  it('keeps two named extracts side by side on one canvas, the second name lowercased', async () => {
    serveExtracts();

    const first = await extract('2026', { table_name: 'h2026' });
    const second = await extract('2025', {
      table_name: 'H2025',
      canvas_id: first.result.canvas_id,
    });

    expect(first.result.table_name).toBe('h2026');
    expect(second.result).toMatchObject({ canvas_id: first.result.canvas_id, table_name: 'h2025' });
    expect(await tableCounts(first.result.canvas_id!)).toEqual({ h2025: 9, h2026: 7 });
    const joined = await sql(
      first.result.canvas_id!,
      'SELECT count(*) AS n FROM h2025 CROSS JOIN h2026',
    );
    expect(String(joined.rows[0]!.n)).toBe('63');
    expect(String(getEnrichment(second.ctx).notice)).not.toContain('Replaced');
  });

  it('names the table a derived-name spill replaces, with its previous row count; the first spill names none', async () => {
    serveExtracts();

    const first = await extract('2026');
    const second = await extract('2025', { canvas_id: first.result.canvas_id });

    expect(String(getEnrichment(first.ctx).notice)).not.toContain('Replaced');
    expect(String(getEnrichment(second.ctx).notice)).toContain(
      'Staged 9 rows as table "ijzp_q8t2_rows" on canvas',
    );
    expect(String(getEnrichment(second.ctx).notice)).toContain(
      'Replaced table "ijzp_q8t2_rows" (previously 7 rows).',
    );
    expect(await tableCounts(first.result.canvas_id!)).toEqual({ ijzp_q8t2_rows: 9 });
  });
});

describe('socrata_query_dataset limit above the per-call cap through the real service (#55)', () => {
  it('serves limit 8000 as one 5,000-row page, names the next offset, and stages the match', async () => {
    serveSoda(
      Array.from({ length: 5002 }, (_, i) => ({ id: String(i + 1) })),
      { 'X-SODA2-Fields': '["id"]', 'X-SODA2-Types': '["number"]' },
    );

    const result = await runToolContract(queryDataset, {
      domain: 'data.cityofchicago.org',
      dataset_id: 'ijzp-q8t2',
      limit: 8000,
    });

    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.rows).toHaveLength(5000);
    expect(sc).toMatchObject({
      total_count: 5002,
      truncated: true,
      cap: 5000,
      canvas_row_count: 5002,
    });
    expect(String(sc.notice)).toMatch(
      /^The requested limit 8000 was served as 5000: the per-call cap is 5000, and more rows may match \(exact count in total_count\)\. Continue with offset 5000\. Staged 5,002 rows as table "ijzp_q8t2_rows"/,
    );
    const pages = fetchMock.calls
      .map((c) => new URL(c.request.url).searchParams)
      .filter((p) => !p.has('$query'))
      .map((p) => p.get('$limit'));
    expect(pages).toEqual(['5000', '50000']);
  });
});

describe('socrata_query_dataset stage input (#69)', () => {
  /** Five rows of a 150-row match: a page that fills limit with more rows past it. */
  const PEEK = { domain: 'data.cityofchicago.org', dataset_id: 'ijzp-q8t2', limit: 5 };

  /** Staging copies sent since the mock was installed: the requests for 50,000 rows. */
  const stagingRequests = () =>
    fetchMock.calls
      .map((c) => new URL(c.request.url).searchParams)
      .filter((p) => p.get('$limit') === '50000');

  /** The page notice a server without a canvas returns for PEEK. */
  const CANVASLESS_NOTICE = `Rows filled the limit — more rows may match (exact count in total_count). Page with offset or raise limit (max 5000). ${UNIQUE_ORDER_PAGING}`;

  /** Run `args` on a server without a canvas, restoring the shared one after. */
  async function withoutCanvas(args: Parameters<typeof runToolContract<typeof queryDataset>>[1]) {
    setCanvas(undefined);
    try {
      return await runToolContract(queryDataset, args);
    } finally {
      setCanvas(canvas);
    }
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('gives a usable staging recipe only for multiple rows on a server with a canvas', async () => {
    serveSoda(CRIMES, CRIME_HEADERS);
    const args = { ...PEEK, table_name: 'PG_tables' };
    const cases = [
      [
        await withoutCanvas(args),
        'Nothing was staged as table "pg_tables": this server has no DataCanvas.',
      ],
      [
        await runToolContract(queryDataset, { ...args, stage: false }),
        'Nothing was staged: stage is false, so table_name "pg_tables" went unused.',
      ],
      [
        await runToolContract(queryDataset, { ...args, offset: 145 }),
        'Nothing was staged as table "pg_tables": no rows match past this page, and only a match that runs past the page is staged. Canvas SQL reserves "pg_tables" for the system catalog. Rerun with a limit below 5 and a different table_name such as crimes_2024 to stage these rows.',
      ],
      [
        await runToolContract(queryDataset, { ...args, offset: 149 }),
        'Nothing was staged as table "pg_tables": no rows match past this page, and only a match that runs past the page is staged.',
      ],
      [
        await runToolContract(queryDataset, { ...args, offset: 145, table_name: 'events' }),
        'Nothing was staged as table "events": no rows match past this page, and only a match that runs past the page is staged. Rerun with a limit below 5 to stage these rows.',
      ],
      [
        await runToolContract(queryDataset, { ...args, offset: 150 }),
        'The offset 150 is past the end of the 150 matching rows. Page with an offset below 150.',
      ],
    ] as const;
    for (const [result, notice] of cases) {
      expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(notice) });
      expect(contentText(result)).toContain(notice);
    }
    expect(stagingRequests()).toEqual([]);
  });

  it.each(['PG_Tables', 'duckdb_views', 'sqlite_master', 'information_schema', 'pg_catalog'])(
    'keeps the page and skips acquisition and the staging request for %s (#76)',
    async (table_name) => {
      serveSoda(CRIMES, CRIME_HEADERS);
      const acquire = vi.spyOn(canvas, 'acquire');
      const result = await runToolContract(queryDataset, { ...PEEK, table_name, offset: 5 });
      const notice = `Rows filled the limit — more rows may match (exact count in total_count). Nothing was staged because canvas SQL reserves "${table_name.toLowerCase()}" for the system catalog. Retry with a different table_name such as crimes_2024. Page with offset or raise limit (max 5000). ${UNIQUE_ORDER_PAGING}`;
      expect(result.structuredContent).toMatchObject({
        rows: CRIMES.slice(5, 10),
        row_count: 5,
        total_count: 150,
        truncated: true,
        shown: 5,
        cap: 5,
        notice,
      });
      for (const key of ['canvas_id', 'canvas_row_count', 'canvas_offset', 'table_name']) {
        expect(result.structuredContent).not.toHaveProperty(key);
      }
      expect(contentText(result)).toContain(notice);
      expect(contentText(result)).toContain('Total matching rows: 150');
      expect(acquire).not.toHaveBeenCalled();
      expect(stagingRequests()).toEqual([]);
      expect(fetchMock.calls).toHaveLength(2);
    },
  );

  it('stages by default: one staging request, one canvas acquired, the staged-table notice', async () => {
    serveSoda(CRIMES, CRIME_HEADERS);
    const acquire = vi.spyOn(canvas, 'acquire');

    const result = await runToolContract(queryDataset, PEEK);

    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc).toMatchObject({
      rows: CRIMES.slice(0, 5),
      row_count: 5,
      total_count: 150,
      truncated: true,
      shown: 5,
      cap: 5,
      canvas_row_count: 150,
      canvas_offset: 0,
      table_name: 'ijzp_q8t2_rows',
    });
    expect(sc.canvas_id).toEqual(expect.any(String));
    expect(sc.notice).toBe(
      `Rows filled the limit — more rows may match (exact count in total_count). Staged 150 rows as table "ijzp_q8t2_rows" on canvas ${String(sc.canvas_id)}: list its columns with socrata_dataframe_describe, then run SQL with socrata_dataframe_query. The staging limit is 50,000 rows; page with offset for rows beyond it. ${UNIQUE_ORDER_PAGING}`,
    );
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(stagingRequests()).toHaveLength(1);
    // The page, the recount, and the staging copy.
    expect(fetchMock.calls).toHaveLength(3);
  });

  it('pages without staging on a server without a canvas', async () => {
    serveSoda(CRIMES, CRIME_HEADERS);

    const result = await withoutCanvas(PEEK);

    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc).toMatchObject({ row_count: 5, total_count: 150, truncated: true, shown: 5, cap: 5 });
    expect(sc.notice).toBe(CANVASLESS_NOTICE);
    for (const key of ['canvas_id', 'canvas_row_count', 'table_name']) {
      expect(sc).not.toHaveProperty(key);
    }
    expect(stagingRequests()).toEqual([]);
    expect(fetchMock.calls).toHaveLength(2);
  });

  it('stage: false sends no staging request, acquires no canvas, and answers as a canvas-less server does', async () => {
    serveSoda(CRIMES, CRIME_HEADERS);
    const staged = await runToolContract(queryDataset, PEEK);
    const canvasless = await withoutCanvas(PEEK);
    fetchMock.restore();
    serveSoda(CRIMES, CRIME_HEADERS);
    const acquire = vi.spyOn(canvas, 'acquire');

    const peek = await runToolContract(queryDataset, { ...PEEK, stage: false });

    expect(peek.isError).toBeFalsy();
    expect(acquire).not.toHaveBeenCalled();
    expect(stagingRequests()).toEqual([]);
    expect(fetchMock.calls).toHaveLength(2);
    const sc = peek.structuredContent as Record<string, unknown>;
    const fields = ['rows', 'row_count', 'total_count', 'truncated', 'shown', 'cap'];
    const pick = (o: unknown) =>
      Object.fromEntries(fields.map((k) => [k, (o as Record<string, unknown>)[k]]));
    expect(pick(sc)).toEqual(pick(staged.structuredContent));
    expect(pick(sc)).toMatchObject({ row_count: 5, total_count: 150, truncated: true, cap: 5 });
    for (const key of ['canvas_id', 'canvas_row_count', 'table_name']) {
      expect(sc).not.toHaveProperty(key);
    }
    expect(sc.notice).toBe(CANVASLESS_NOTICE);
    expect(sc).toEqual(canvasless.structuredContent);
    expect(contentText(peek)).toBe(contentText(canvasless));
  });

  it('stage: true answers exactly as the omitted default', async () => {
    serveSoda(CRIMES, CRIME_HEADERS);
    const omitted = await runToolContract(queryDataset, PEEK);
    const explicit = await runToolContract(queryDataset, { ...PEEK, stage: true });

    const strip = (o: unknown) => {
      const { canvas_id: id, notice, ...rest } = o as Record<string, unknown>;
      return { ...rest, notice: String(notice).replace(String(id), '<canvas>') };
    };
    expect(strip(explicit.structuredContent)).toEqual(strip(omitted.structuredContent));
    expect((explicit.structuredContent as Record<string, unknown>).canvas_row_count).toBe(150);
    // Two calls, each sending its own staging copy.
    expect(stagingRequests()).toHaveLength(2);
  });

  it('stage: false leaves a held canvas unchanged and names the canvas_id and table_name it did not use', async () => {
    serveSoda(CRIMES, CRIME_HEADERS);
    const first = await runToolContract(queryDataset, { ...PEEK, table_name: 'all_crimes' });
    const canvasId = String((first.structuredContent as Record<string, unknown>).canvas_id);
    const tables = async () =>
      (
        await dataframeDescribe.handler(
          dataframeDescribe.input.parse({ canvas_id: canvasId }),
          createMockContext({ errors: dataframeDescribe.errors }),
        )
      ).tables.map((t) => [t.table_id, t.row_count]);
    expect(await tables()).toEqual([['all_crimes', 150]]);
    fetchMock.restore();
    serveSoda(CRIMES, CRIME_HEADERS);
    const acquire = vi.spyOn(canvas, 'acquire');

    const peek = await runToolContract(queryDataset, {
      ...PEEK,
      where: "primary_type='THEFT'",
      canvas_id: canvasId,
      table_name: 'thefts',
      stage: false,
    });

    expect(acquire).not.toHaveBeenCalled();
    expect(stagingRequests()).toEqual([]);
    expect(await tables()).toEqual([['all_crimes', 150]]);
    const sc = peek.structuredContent as Record<string, unknown>;
    for (const key of ['canvas_id', 'canvas_row_count', 'table_name']) {
      expect(sc).not.toHaveProperty(key);
    }
    const notice = `Rows filled the limit — more rows may match (exact count in total_count). Nothing was staged: stage is false, so canvas_id ${canvasId} and table_name "thefts" went unused. Page with offset or raise limit (max 5000). ${UNIQUE_ORDER_PAGING}`;
    expect(sc.notice).toBe(notice);
    expect(contentText(peek)).toContain(`> ${notice}`);
  });

  it('stage: false names an unused canvas_id alone', async () => {
    serveSoda(CRIMES, CRIME_HEADERS);
    const first = await runToolContract(queryDataset, PEEK);
    const canvasId = String((first.structuredContent as Record<string, unknown>).canvas_id);

    const peek = await runToolContract(queryDataset, {
      ...PEEK,
      canvas_id: canvasId,
      stage: false,
    });

    expect((peek.structuredContent as Record<string, unknown>).notice).toBe(
      `Rows filled the limit — more rows may match (exact count in total_count). Nothing was staged: stage is false, so canvas_id ${canvasId} went unused. Page with offset or raise limit (max 5000). ${UNIQUE_ORDER_PAGING}`,
    );
  });

  it('stage: false names an unused table_name on a page holding the whole match, instead of the stage-it hint', async () => {
    serveSoda(CRIMES.slice(0, 3), CRIME_HEADERS);
    const staged = await runToolContract(queryDataset, { ...PEEK, table_name: 'thefts' });
    expect((staged.structuredContent as Record<string, unknown>).notice).toBe(
      'Nothing was staged as table "thefts": no rows match past this page, and only a match that runs past the page is staged. Rerun with a limit below 3 to stage these rows.',
    );

    const peek = await runToolContract(queryDataset, {
      ...PEEK,
      table_name: 'thefts',
      stage: false,
    });

    const sc = peek.structuredContent as Record<string, unknown>;
    expect(sc.row_count).toBe(3);
    expect(sc).not.toHaveProperty('truncated');
    const notice = 'Nothing was staged: stage is false, so table_name "thefts" went unused.';
    expect(sc.notice).toBe(notice);
    expect(contentText(peek)).toContain(`> ${notice}`);
  });

  it('stage: false serves an over-cap limit at 5,000 with the continue notice and no staging', async () => {
    serveSoda(
      Array.from({ length: 5002 }, (_, i) => ({ id: String(i + 1) })),
      { 'X-SODA2-Fields': '["id"]', 'X-SODA2-Types': '["number"]' },
    );
    const acquire = vi.spyOn(canvas, 'acquire');

    const result = await runToolContract(queryDataset, { ...PEEK, limit: 8000, stage: false });

    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.rows).toHaveLength(5000);
    expect(sc).toMatchObject({ total_count: 5002, truncated: true, shown: 5000, cap: 5000 });
    expect(sc).not.toHaveProperty('canvas_id');
    expect(sc.notice).toBe(
      `The requested limit 8000 was served as 5000: the per-call cap is 5000, and more rows may match (exact count in total_count). Continue with offset 5000. ${UNIQUE_ORDER_PAGING}`,
    );
    expect(acquire).not.toHaveBeenCalled();
    expect(stagingRequests()).toEqual([]);
  });

  it('stage: false past the end answers as the default call: the past-the-end notice, no unused-input sentence', async () => {
    serveSoda(CRIMES, CRIME_HEADERS);
    const args = { ...PEEK, offset: 200, table_name: 'thefts' };
    const staged = await runToolContract(queryDataset, args);
    const peek = await runToolContract(queryDataset, { ...args, stage: false });

    const notice = `The offset 200 is past the end of the 150 matching rows. Page with an offset below 150. ${UNIQUE_ORDER_PAGING}`;
    expect((staged.structuredContent as Record<string, unknown>).notice).toBe(notice);
    expect(peek.structuredContent).toEqual(staged.structuredContent);
    expect(contentText(peek)).toBe(contentText(staged));
  });

  it.each([
    ['omitted', {}],
    ['false', { stage: false }],
  ])(
    'stage %s changes nothing on a server without a canvas, a named table included',
    async (_label, stage) => {
      serveSoda(CRIMES, CRIME_HEADERS);
      const args = { ...PEEK, table_name: 'thefts' };
      const baseline = await withoutCanvas(args);
      const result = await withoutCanvas({ ...args, ...stage });

      expect(result.structuredContent).toEqual(baseline.structuredContent);
      expect(contentText(result)).toBe(contentText(baseline));
      expect((result.structuredContent as Record<string, unknown>).notice).toBe(
        `Rows filled the limit — more rows may match (exact count in total_count). Nothing was staged as table "thefts": this server has no DataCanvas. Page with offset or raise limit (max 5000). ${UNIQUE_ORDER_PAGING}`,
      );
      expect(stagingRequests()).toEqual([]);
    },
  );

  it('rejects a stage value that is not a boolean before any request', async () => {
    serveSoda(CRIMES, CRIME_HEADERS);

    // Deliberately not a boolean: the schema, not the type system, must refuse it.
    const stage = 'sometimes' as unknown as boolean;
    const result = await runToolContract(queryDataset, { ...PEEK, stage });

    expect(result.isError).toBe(true);
    const { error } = result.structuredContent as {
      error: { code: number; data: Record<string, unknown> };
    };
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data.issues).toEqual([
      expect.objectContaining({ code: 'invalid_type', expected: 'boolean', path: ['stage'] }),
    ]);
    expect(contentText(result)).toContain(
      'stage: Invalid input: expected boolean, received string',
    );
    expect(fetchMock.calls).toHaveLength(0);
  });

  it('describes stage and names it wherever the spill is described', () => {
    expect(queryDataset.input.shape.stage.description).toBe(
      'Stage the matching rows on a canvas when more rows match past this page and the server has a canvas. Default true. Pass false to return the page alone, skipping the staging request; canvas_id, table_name and stage_limit then go unused.',
    );
    for (const text of [
      queryDataset.description,
      queryDataset.input.shape.limit.description,
      queryDataset.input.shape.canvas_id.description,
      queryDataset.enrichment!.notice.description,
      queryDataset.enrichment!.truncated.description,
    ]) {
      // The input by name, not "staged" or "staging", which the 0.6.0 texts already carried.
      expect(text).toMatch(/\bstage (is (not )?)?false\b/);
    }
  });
});

/** Grouped inspection-count shape modeled on data.cityofnewyork.us/43nn-pn8j (ties at n=28). */
const NYC_GROUPS = Array.from({ length: 120 }, (_, i) => ({
  camis: String(40_000_000 + i),
  n: String(i < 20 ? 89 - i : i < 70 ? 28 : 27 - Math.floor((i - 70) / 10)),
}));
const NYC_HEADERS = {
  'X-SODA2-Fields': '["camis","n"]',
  'X-SODA2-Types': '["text","number"]',
};

describe('pagination order passthrough and positive-offset spill characterization (#81, #82)', () => {
  it('passes caller $order verbatim across offset pages without mutating it, and stages from offset', async () => {
    serveSoda(NYC_GROUPS, NYC_HEADERS, '43nn-pn8j');

    const page0 = await runToolContract(queryDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: '43nn-pn8j',
      select: 'camis, count(*) as n',
      group: 'camis',
      order: 'n DESC',
      stage: false,
      limit: 50,
      offset: 0,
    });
    const page1 = await runToolContract(queryDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: '43nn-pn8j',
      select: 'camis, count(*) as n',
      group: 'camis',
      order: 'n DESC',
      stage: false,
      limit: 50,
      offset: 50,
    });

    expect(page0.isError).toBeFalsy();
    expect(page1.isError).toBeFalsy();
    // 2 upstream calls per stage:false truncated page (main query + recount).
    expect(fetchMock.calls).toHaveLength(4);
    const dataOrders = fetchMock.calls
      .map((c) => new URL(c.request.url).searchParams)
      .filter((p) => !p.has('$query'))
      .map((p) => p.get('$order'));
    expect(dataOrders).toEqual(['n DESC', 'n DESC']);

    fetchMock.restore();
    serveSoda(NYC_GROUPS, NYC_HEADERS, '43nn-pn8j');

    const offsetSpill = await runToolContract(queryDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: '43nn-pn8j',
      select: 'camis, count(*) as n',
      group: 'camis',
      order: 'n DESC, camis',
      limit: 10,
      offset: 20,
    });
    const sc = offsetSpill.structuredContent as Record<string, unknown>;
    expect(sc.canvas_row_count).toBe(100);
    expect(sc.total_count).toBe(120);
    // 3 upstream calls for a spill (main query + recount + 1 staging fetch).
    expect(fetchMock.calls).toHaveLength(3);
    const stats = await sql(
      String(sc.canvas_id),
      'SELECT max(n) AS max_n, count(*) AS cnt FROM t_43nn_pn8j_rows',
    );
    expect(stats.rows[0]).toEqual({ max_n: 28, cnt: '100' });
  });
});

describe('unique-order pagination guidance (#81)', () => {
  /**
   * Serve two pages mimicking SODA's per-request tie ordering when `order` is
   * `"n DESC"` (flips tie order on the second request so `n=28` rows repeat),
   * while keeping `"n DESC, camis"` deterministic.
   */
  function serveNycPaging() {
    let dataRequest = 0;
    fetchMock = createFetchMock([
      {
        match: (request) => new URL(request.url).pathname === '/resource/43nn-pn8j.json',
        respond: (request) => {
          const params = new URL(request.url).searchParams;
          if (params.has('$query')) return recountOf(NYC_GROUPS);
          const reqOrder = params.get('$order');
          const flipTies = reqOrder === 'n DESC' && dataRequest % 2 === 1;
          dataRequest++;
          const ordered = flipTies
            ? NYC_GROUPS.toSorted(
                (a, b) => Number(b.n) - Number(a.n) || b.camis.localeCompare(a.camis),
              )
            : NYC_GROUPS;
          const offset = Number(params.get('$offset') ?? 0);
          const limit = Number(params.get('$limit'));
          return Response.json(ordered.slice(offset, offset + limit), { headers: NYC_HEADERS });
        },
      },
    ]);
    fetchMock.install();
  }

  it.each([
    ['tied order', 'n DESC'],
    ['omitted order', undefined],
    ['explicit unique order', 'n DESC, camis'],
  ])(
    'guides callers to keep one unique order across pages without mutating $order (%s)',
    async (_label, order) => {
      serveNycPaging();
      const base = {
        domain: 'data.cityofnewyork.us',
        dataset_id: '43nn-pn8j',
        select: 'camis, count(*) as n',
        group: 'camis',
        ...(order ? { order } : {}),
        stage: false,
        limit: 50,
      };

      const page0 = await runToolContract(queryDataset, { ...base, offset: 0 });
      const page1 = await runToolContract(queryDataset, { ...base, offset: 50 });

      for (const page of [page0, page1]) {
        const sc = page.structuredContent as Record<string, unknown>;
        const notice = String(sc.notice);
        expect(notice).toContain('Keep one unique order across offset pages');
        expect(notice).toContain(':id');
        expect(notice).toContain('all grouping expressions');
        expect(notice).toContain('all distinct projected values');
        expect(notice).toContain('live updates can still shift pages');
        const text = contentText(page);
        expect(text).toContain(
          '_Total matching rows: 120 — paginate with offset using one unique order, or narrow the query._',
        );
        expect(text).toContain(`> ${notice}`);
      }
      // Exactly 2 upstream requests per stage:false truncated page (main + recount), $order untouched.
      expect(fetchMock.calls).toHaveLength(4);
      const sentOrders = fetchMock.calls
        .map((c) => new URL(c.request.url).searchParams)
        .filter((p) => !p.has('$query'))
        .map((p) => p.get('$order'));
      expect(sentOrders).toEqual([order ?? null, order ?? null]);
    },
  );

  it('adds unique-order guidance to past-end offset notices (counted and recount-failed)', async () => {
    serveSoda(NYC_GROUPS, NYC_HEADERS, '43nn-pn8j');
    const counted = await runToolContract(queryDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: '43nn-pn8j',
      limit: 10,
      offset: 500,
    });
    const countedSc = counted.structuredContent as Record<string, unknown>;
    expect(String(countedSc.notice)).toContain(
      'The offset 500 is past the end of the 120 matching rows. Page with an offset below 120. Keep one unique order across offset pages',
    );
    expect(contentText(counted)).toContain(
      '_Total matching rows: 120 — paginate with offset using one unique order, or narrow the query._',
    );

    fetchMock.restore();
    fetchMock = createFetchMock([
      {
        match: (request) => new URL(request.url).pathname === '/resource/43nn-pn8j.json',
        respond: (request) => {
          const params = new URL(request.url).searchParams;
          if (params.has('$query')) return new Response('fail', { status: 500 });
          return Response.json([], { headers: NYC_HEADERS });
        },
      },
    ]);
    fetchMock.install();

    const uncounted = await runToolContract(queryDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: '43nn-pn8j',
      limit: 10,
      offset: 500,
    });
    const uncountedSc = uncounted.structuredContent as Record<string, unknown>;
    expect(uncountedSc).not.toHaveProperty('total_count');
    expect(String(uncountedSc.notice)).toContain(
      'No rows returned at offset 500; the offset may be past the end of the matching rows, which could not be counted. Rerun with offset 0 to tell that apart from a filter that matches nothing. Keep one unique order across offset pages',
    );
  });

  it('documents unique-order rules and the live-data caveat on order, offset, limit, output.canvas_id, and enrichment.notice', () => {
    const surfaces = [
      queryDataset.input.shape.order.description,
      queryDataset.input.shape.offset.description,
      queryDataset.input.shape.limit.description,
      queryDataset.output.shape.canvas_id.description,
      queryDataset.enrichment!.notice.description,
    ];
    for (const desc of surfaces) {
      expect(desc).toContain(':id');
      expect(desc).toContain('all grouping expressions');
      expect(desc).toContain('all distinct projected values');
      expect(desc).toContain('live updates');
    }
    expect(queryDataset.description).toContain('order="n DESC, col"');
    expect(queryDataset.description).toContain('starting at offset');
  });
});

describe('canvas_offset and positive-offset staging disclosure (#82)', () => {
  it.each([
    ['omitted order', undefined],
    ['non-unique order', 'n DESC'],
    ['unique order', 'n DESC, camis'],
  ])(
    'offset: 0 spill sets canvas_offset: 0 on both surfaces without an excluded-rows warning (%s)',
    async (_label, order) => {
      serveSoda(NYC_GROUPS, NYC_HEADERS, '43nn-pn8j');

      const result = await runToolContract(queryDataset, {
        domain: 'data.cityofnewyork.us',
        dataset_id: '43nn-pn8j',
        select: 'camis, count(*) as n',
        group: 'camis',
        ...(order ? { order } : {}),
        limit: 10,
        offset: 0,
      });

      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc.canvas_offset).toBe(0);
      expect(sc.canvas_row_count).toBe(120);
      expect(sc.total_count).toBe(120);
      expect(String(sc.notice)).not.toContain('excluding');
      expect(String(sc.notice)).not.toContain('rerun with offset 0');
      expect(String(sc.notice)).toContain('Keep one unique order across offset pages');
      const text = contentText(result);
      const canvasLine = text.split('\n').find((l) => l.startsWith('**Canvas ID:**')) ?? '';
      expect(canvasLine).toContain('120 rows staged as table `t_43nn_pn8j_rows` from offset 0;');
      expect(canvasLine).toContain('using one unique order');
      expect(canvasLine).not.toContain('earlier rows excluded');
      expect(fetchMock.calls).toHaveLength(3);

      const stats = await sql(
        String(sc.canvas_id),
        'SELECT max(n) AS max_n, count(*) AS cnt FROM t_43nn_pn8j_rows',
      );
      expect(stats.rows[0]).toEqual({ max_n: 89, cnt: '120' });
    },
  );

  it('offset > 0 spill sets canvas_offset on both surfaces and discloses excluded earlier rows with offset 0 recovery', async () => {
    serveSoda(NYC_GROUPS, NYC_HEADERS, '43nn-pn8j');

    const result = await runToolContract(queryDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: '43nn-pn8j',
      select: 'camis, count(*) as n',
      group: 'camis',
      order: 'n DESC, camis',
      limit: 10,
      offset: 20,
    });

    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.canvas_offset).toBe(20);
    expect(sc.canvas_row_count).toBe(100);
    expect(sc.total_count).toBe(120);
    expect(sc.notice).toBe(
      `Rows filled the limit — more rows may match (exact count in total_count). Staged 100 rows as table "t_43nn_pn8j_rows" on canvas ${String(sc.canvas_id)}: list its columns with socrata_dataframe_describe, then run SQL with socrata_dataframe_query. The staged copy starts at offset 20 (excluding the 20 earlier rows) and has a limit of 50,000 rows from that offset — rerun with offset 0 to stage from the start, or page with offset for rows beyond it. Keep one unique order across offset pages (tie-break with :id for plain rows where available, all grouping expressions for grouped queries, or all distinct projected values for SELECT DISTINCT; restart at offset 0 if adding or changing order, and note live updates can still shift pages).`,
    );
    const text = contentText(result);
    const canvasLine = text.split('\n').find((l) => l.startsWith('**Canvas ID:**')) ?? '';
    expect(canvasLine).toContain('100 rows staged as table `t_43nn_pn8j_rows` from offset 20;');
    expect(canvasLine).toContain('earlier rows excluded');
    expect(canvasLine).toContain('rerun with offset 0 to stage from the start');
    expect(canvasLine).toContain('using one unique order');
    expect(fetchMock.calls).toHaveLength(3);

    const stats = await sql(
      String(sc.canvas_id),
      'SELECT max(n) AS max_n, count(*) AS cnt FROM t_43nn_pn8j_rows',
    );
    expect(stats.rows[0]).toEqual({ max_n: 28, cnt: '100' });
  });

  it('uses singular row wording when spilling at offset: 1', async () => {
    serveSoda(NYC_GROUPS, NYC_HEADERS, '43nn-pn8j');

    const result = await runToolContract(queryDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: '43nn-pn8j',
      limit: 5,
      offset: 1,
    });

    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.canvas_offset).toBe(1);
    expect(String(sc.notice)).toContain('starts at offset 1 (excluding the 1 earlier row)');
    expect(contentText(result)).toContain('from offset 1;');
  });

  it('combines offset > 0 spill with limit clamping, table replacement, cap reached, and failed recount', async () => {
    // (a) Limit clamping + offset: 1000 (total 6005 rows, page serves 5000, spill stages 5005)
    const rows6k = Array.from({ length: 6005 }, (_, i) => ({ id: String(i + 1) }));
    const idHeaders = { 'X-SODA2-Fields': '["id"]', 'X-SODA2-Types': '["number"]' };
    serveSoda(rows6k, idHeaders);

    const clamped = await runToolContract(queryDataset, {
      domain: 'data.cityofchicago.org',
      dataset_id: 'ijzp-q8t2',
      limit: 8000,
      offset: 1000,
    });
    const clampedSc = clamped.structuredContent as Record<string, unknown>;
    expect(clampedSc).toMatchObject({
      canvas_offset: 1000,
      canvas_row_count: 5005,
      total_count: 6005,
      cap: 5000,
    });
    expect(String(clampedSc.notice)).toContain(
      'The requested limit 8000 was served as 5000: the per-call cap is 5000, and more rows may match (exact count in total_count). Continue with offset 6000.',
    );
    expect(String(clampedSc.notice)).toContain(
      'The staged copy starts at offset 1000 (excluding the 1,000 earlier rows) and has a limit of 50,000 rows from that offset — rerun with offset 0 to stage from the start',
    );
    expect(String(clampedSc.notice)).toContain('Keep one unique order across offset pages');
    expect(fetchMock.calls).toHaveLength(3);

    // (b) Table replacement + offset: 1000 on the same canvas
    fetchMock.restore();
    serveSoda(rows6k, idHeaders);
    const replaced = await runToolContract(queryDataset, {
      domain: 'data.cityofchicago.org',
      dataset_id: 'ijzp-q8t2',
      canvas_id: String(clampedSc.canvas_id),
      limit: 5,
      offset: 1000,
    });
    const replacedSc = replaced.structuredContent as Record<string, unknown>;
    expect(replacedSc).toMatchObject({
      canvas_id: clampedSc.canvas_id,
      canvas_offset: 1000,
      canvas_row_count: 5005,
    });
    expect(String(replacedSc.notice)).toContain(
      'Replaced table "ijzp_q8t2_rows" (previously 5,005 rows). The staged copy starts at offset 1000 (excluding the 1,000 earlier rows)',
    );

    // (c) Cap reached (50,000 staged rows) at offset: 1000 out of 55,000 total
    fetchMock.restore();
    const rows55k = Array.from({ length: 55_000 }, (_, i) => ({ id: String(i + 1) }));
    serveSoda(rows55k, idHeaders);
    const capped = await runToolContract(queryDataset, {
      domain: 'data.cityofchicago.org',
      dataset_id: 'ijzp-q8t2',
      limit: 2,
      offset: 1000,
    });
    const cappedSc = capped.structuredContent as Record<string, unknown>;
    expect(cappedSc).toMatchObject({
      canvas_offset: 1000,
      canvas_row_count: 50_000,
      total_count: 55_000,
    });
    expect(String(cappedSc.notice)).toContain('Staged 50,000 rows as table "ijzp_q8t2_rows"');
    expect(String(cappedSc.notice)).toContain(
      'The staged copy starts at offset 1000 (excluding the 1,000 earlier rows) and has a limit of 50,000 rows from that offset — rerun with offset 0 to stage from the start',
    );
    expect(contentText(capped)).toContain(
      '50,000 rows staged as table `ijzp_q8t2_rows` from offset 1000;',
    );

    // (d) Failed recount + offset: 20 spill
    fetchMock.restore();
    serveWithStaging(
      CRIMES,
      (request) => {
        const offset = Number(new URL(request.url).searchParams.get('$offset') ?? 0);
        return Response.json(CRIMES.slice(offset), { headers: CRIME_HEADERS });
      },
      () => new Response('timeout', { status: 504 }),
    );
    const failedRecount = await runToolContract(queryDataset, {
      domain: 'data.cityofchicago.org',
      dataset_id: 'ijzp-q8t2',
      limit: 2,
      offset: 20,
    });
    const frSc = failedRecount.structuredContent as Record<string, unknown>;
    expect(frSc).toMatchObject({ canvas_offset: 20, canvas_row_count: 130 });
    expect(frSc).not.toHaveProperty('total_count');
    expect(String(frSc.notice)).toContain('Coverage beyond the staged rows is unknown');
    expect(contentText(failedRecount)).toContain('Coverage beyond the staged rows is unknown');
    expect(String(frSc.notice)).not.toContain('total_count');
    expect(String(frSc.notice)).toContain(
      'The staged copy starts at offset 20 (excluding the 20 earlier rows)',
    );
    expect(contentText(failedRecount)).toContain('from offset 20;');
  });

  it('omits canvas_offset on both surfaces whenever an offset > 0 call stages nothing', async () => {
    // 1. stage: false
    serveSoda(CRIMES, CRIME_HEADERS);
    const noStage = await runToolContract(queryDataset, {
      domain: 'data.cityofchicago.org',
      dataset_id: 'ijzp-q8t2',
      limit: 5,
      offset: 20,
      stage: false,
    });
    // 2. un-truncated page at end of dataset
    const endPage = await runToolContract(queryDataset, {
      domain: 'data.cityofchicago.org',
      dataset_id: 'ijzp-q8t2',
      limit: 5,
      offset: 145,
    });
    // 3. reserved table_name
    const reserved = await runToolContract(queryDataset, {
      domain: 'data.cityofchicago.org',
      dataset_id: 'ijzp-q8t2',
      limit: 5,
      offset: 20,
      table_name: 'pg_tables',
    });
    // 4. past-end empty page
    const pastEnd = await runToolContract(queryDataset, {
      domain: 'data.cityofchicago.org',
      dataset_id: 'ijzp-q8t2',
      limit: 5,
      offset: 200,
    });
    // 5. canvas disabled
    setCanvas(undefined);
    let disabled: Awaited<ReturnType<typeof runToolContract<typeof queryDataset>>>;
    try {
      disabled = await runToolContract(queryDataset, {
        domain: 'data.cityofchicago.org',
        dataset_id: 'ijzp-q8t2',
        limit: 5,
        offset: 20,
      });
    } finally {
      setCanvas(canvas);
    }
    // 6. failed spill (rate_limited)
    fetchMock.restore();
    serveWithStaging(
      CRIMES,
      () => new Response(null, { status: 429, headers: { 'Retry-After': '120' } }),
    );
    const failedSpill = await runToolContract(queryDataset, {
      domain: 'data.cityofchicago.org',
      dataset_id: 'ijzp-q8t2',
      limit: 5,
      offset: 20,
    });

    for (const res of [noStage, endPage, reserved, pastEnd, disabled, failedSpill]) {
      const sc = res.structuredContent as Record<string, unknown>;
      expect(sc).not.toHaveProperty('canvas_offset');
      expect(sc).not.toHaveProperty('canvas_id');
      expect(contentText(res)).not.toContain('**Canvas ID:**');
      expect(contentText(res)).not.toContain('from offset ');
    }
  });

  it('validates canvas_offset as a non-negative integer in the output schema', () => {
    const base = {
      rows: [{ id: '1' }],
      row_count: 1,
      assembled_query: '$limit=1',
      domain: 'data.cityofchicago.org',
      dataset_id: 'ijzp-q8t2',
    };
    expect(queryDataset.output.safeParse({ ...base, canvas_offset: 0 }).success).toBe(true);
    expect(queryDataset.output.safeParse({ ...base, canvas_offset: 1000 }).success).toBe(true);
    expect(queryDataset.output.safeParse(base).success).toBe(true);
    expect(queryDataset.output.safeParse({ ...base, canvas_offset: -1 }).success).toBe(false);
    expect(queryDataset.output.safeParse({ ...base, canvas_offset: 1.5 }).success).toBe(false);
  });
});

describe('characterization: header-bearing and unstaged headerless spills make zero views requests (#80, #83)', () => {
  const FDPT_ROWS = [
    { schooldbn: '01M015', district: '1', geapps_prog1: '55' },
    { schooldbn: '01M019', district: '1', geapps_prog1: '99' },
    { schooldbn: '01M020', district: '1', geapps_prog1: '3009' },
  ];

  it('sends zero /api/views requests for a header-bearing spill, stage: false, and an unstaged below-limit headerless query', async () => {
    serveSoda(CRIMES, CRIME_HEADERS);
    const headerBearing = await runToolContract(queryDataset, {
      domain: 'data.cityofchicago.org',
      dataset_id: 'ijzp-q8t2',
      limit: 2,
    });
    expect(headerBearing.isError).toBeFalsy();
    expect(viewsCalls()).toHaveLength(0);

    fetchMock.restore();
    serveSoda(FDPT_ROWS, {}, 'fdpt-nzk4');

    const noStage = await runToolContract(queryDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: 'fdpt-nzk4',
      limit: 2,
      stage: false,
    });
    expect(noStage.isError).toBeFalsy();
    expect(noStage.structuredContent).not.toHaveProperty('canvas_id');
    expect(viewsCalls()).toHaveLength(0);

    const belowLimit = await runToolContract(queryDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: 'fdpt-nzk4',
      limit: 10,
    });
    expect(belowLimit.isError).toBeFalsy();
    expect(belowLimit.structuredContent).not.toHaveProperty('canvas_id');
    expect(viewsCalls()).toHaveLength(0);
  });
});

describe('headerless wide-table /api/views fallback, TRY_CAST disclosure, and #660 finite-double guard (#80)', () => {
  // Faithful NYC fdpt-nzk4 shape: 464 columns (38 number, 426 text), 165 all-null
  // (including prefnote_prog1), geapps_prog1 lexical max "99" vs numeric max 3009.
  const NUM_COLS = [
    'district',
    ...Array.from({ length: 15 }, (_, i) => `geapps_prog${i + 1}`),
    ...Array.from({ length: 22 }, (_, i) => `seat_num_${i + 1}`),
  ];
  const POPULATED_TEXT_COLS = [
    'schooldbn',
    ...Array.from({ length: 260 }, (_, i) => `text_col_${i + 1}`),
  ];
  const ALL_NULL_TEXT_COLS = [
    'prefnote_prog1',
    ...Array.from({ length: 164 }, (_, i) => `null_col_${i + 1}`),
  ];
  const FDPT_VIEWS_BODY = {
    id: 'fdpt-nzk4',
    assetType: 'dataset',
    columns: [
      ...NUM_COLS.map((fieldName) => ({
        fieldName,
        dataTypeName: 'number',
        renderTypeName: 'number',
      })),
      ...POPULATED_TEXT_COLS.map((fieldName) => ({
        fieldName,
        dataTypeName: 'text',
        renderTypeName: 'text',
      })),
      ...ALL_NULL_TEXT_COLS.map((fieldName) => ({
        fieldName,
        dataTypeName: 'text',
        renderTypeName: 'text',
      })),
    ],
  };
  const GEAPPS_VALUES = ['55', '101', '252', undefined, '59', '99', '3009'];
  const FDPT_ROWS = GEAPPS_VALUES.map((geapps, i) => {
    const row: Record<string, unknown> = {
      schooldbn: `01M0${15 + i}`,
      district: String((i % 32) + 1),
      ...(geapps !== undefined ? { geapps_prog1: geapps } : {}),
    };
    for (const col of NUM_COLS.slice(2)) row[col] = String(i + 1);
    for (const col of POPULATED_TEXT_COLS.slice(1)) row[col] = `v${i}`;
    return row;
  });

  it.each([
    ['omitted select', undefined],
    ['select "*"', '*'],
  ])(
    'fdpt-nzk4 unprojected spill (%s) resolves 464 columns (38 DOUBLE, 165 all-null) via /api/views and max(geapps_prog1) = 3009',
    async (_label, select) => {
      serveHeaderlessWithViews(FDPT_ROWS, () => Response.json(FDPT_VIEWS_BODY));

      const result = await runToolContract(queryDataset, {
        domain: 'data.cityofnewyork.us',
        dataset_id: 'fdpt-nzk4',
        ...(select ? { select } : {}),
        limit: 5,
      });

      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as Record<string, unknown>;
      expect(viewsCalls()).toHaveLength(1);
      expect(sc.canvas_row_count).toBe(FDPT_ROWS.length);
      expect(String(sc.notice)).not.toContain('TRY_CAST');
      expect(contentText(result)).not.toContain('TRY_CAST');

      const types = await describeTypes(String(sc.canvas_id));
      expect(Object.keys(types)).toHaveLength(464);
      expect(Object.values(types).filter((t) => t === 'DOUBLE')).toHaveLength(38);
      expect(types.geapps_prog1).toBe('DOUBLE');
      expect(types.prefnote_prog1).toBe('VARCHAR');

      const agg = await sql(
        String(sc.canvas_id),
        'SELECT max(geapps_prog1) AS hi, count(prefnote_prog1) AS nulls FROM fdpt_nzk4_rows',
      );
      expect(agg.rows[0]).toEqual({ hi: 3009, nulls: '0' });
    },
  );

  it.each([
    ['wide projection', { select: "*, 'text' as x_alias" }],
    ['grouped headerless query', { select: 'district, count(*) as n', group: 'district' }],
  ])(
    '%s skips /api/views (0 calls), stages inferred types, and discloses TRY_CAST on both surfaces',
    async (_label, clauses) => {
      serveHeaderlessWithViews(
        FDPT_ROWS.map((r) => ({ ...r, x_alias: 'text', n: '2' })),
        () => Response.json(FDPT_VIEWS_BODY),
      );

      const result = await runToolContract(queryDataset, {
        domain: 'data.cityofnewyork.us',
        dataset_id: 'fdpt-nzk4',
        ...clauses,
        limit: 2,
      });

      expect(result.isError).toBeFalsy();
      expect(viewsCalls()).toHaveLength(0);
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc.canvas_id).toEqual(expect.any(String));
      expect(String(sc.notice)).toContain('TRY_CAST(col AS DOUBLE)');
      expect(String(sc.notice)).toContain('all-null columns are omitted');
      expect(contentText(result)).toContain('TRY_CAST(col AS DOUBLE)');
      const types = await describeTypes(String(sc.canvas_id));
      expect(types.geapps_prog1).toBe('VARCHAR');
      expect(types).not.toHaveProperty('prefnote_prog1');
    },
  );

  it('degrades to inferred types with TRY_CAST notice when /api/views fails or redirects off-host', async () => {
    serveHeaderlessWithViews(FDPT_ROWS, () => new Response('down', { status: 503 }));
    const failed = await runToolContract(queryDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: 'fdpt-nzk4',
      limit: 2,
    });
    expect(viewsCalls()).toHaveLength(1);
    expect(String((failed.structuredContent as Record<string, unknown>).notice)).toContain(
      'TRY_CAST(col AS DOUBLE)',
    );
    expect(contentText(failed)).toContain('TRY_CAST(col AS DOUBLE)');
    expect(
      (await describeTypes(String((failed.structuredContent as Record<string, unknown>).canvas_id)))
        .geapps_prog1,
    ).toBe('VARCHAR');

    fetchMock.restore();
    serveHeaderlessWithViews(FDPT_ROWS, () => {
      const res = Response.json({ id: 'xxxx-yyyy', columns: FDPT_VIEWS_BODY.columns });
      Object.defineProperty(res, 'url', {
        value: 'https://other.example/api/views/fdpt-nzk4.json',
      });
      return res;
    });
    const redirected = await runToolContract(queryDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: 'fdpt-nzk4',
      limit: 2,
    });
    expect(viewsCalls()).toHaveLength(1);
    expect(String((redirected.structuredContent as Record<string, unknown>).notice)).toContain(
      'TRY_CAST(col AS DOUBLE)',
    );
    expect(
      (
        await describeTypes(
          String((redirected.structuredContent as Record<string, unknown>).canvas_id),
        )
      ).geapps_prog1,
    ).toBe('VARCHAR');
  });

  it('keeps number columns with non-numeric or non-finite values as VARCHAR without crashing staging (#660)', async () => {
    const dirtyRows = [
      {
        clean_num: '-3.14',
        sci_num: '1e5',
        empty_str: '',
        blank_str: '   ',
        na_str: 'N/A',
        comma_str: '1,234',
        nan_str: 'NaN',
        inf_str: 'Infinity',
        overflow_str: '1e400',
      },
      {
        clean_num: '42',
        sci_num: '+2.5e-1',
        empty_str: '10',
        blank_str: '20',
        na_str: '30',
        comma_str: '40',
        nan_str: '50',
        inf_str: '60',
        overflow_str: '70',
      },
      {
        clean_num: '0',
        sci_num: '100',
        empty_str: '11',
        blank_str: '21',
        na_str: '31',
        comma_str: '41',
        nan_str: '51',
        inf_str: '61',
        overflow_str: '71',
      },
    ];
    const fields = [
      'clean_num',
      'sci_num',
      'all_null_num',
      'empty_str',
      'blank_str',
      'na_str',
      'comma_str',
      'nan_str',
      'inf_str',
      'overflow_str',
    ];
    serveSoda(dirtyRows, {
      'X-SODA2-Fields': JSON.stringify(fields),
      'X-SODA2-Types': JSON.stringify(fields.map(() => 'number')),
    });

    const result = await runToolContract(queryDataset, {
      domain: 'data.cityofchicago.org',
      dataset_id: 'ijzp-q8t2',
      limit: 1,
    });

    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.canvas_row_count).toBe(3);
    expect(await describeTypes(String(sc.canvas_id))).toEqual({
      clean_num: 'DOUBLE',
      sci_num: 'DOUBLE',
      all_null_num: 'DOUBLE',
      empty_str: 'VARCHAR',
      blank_str: 'VARCHAR',
      na_str: 'VARCHAR',
      comma_str: 'VARCHAR',
      nan_str: 'VARCHAR',
      inf_str: 'VARCHAR',
      overflow_str: 'VARCHAR',
    });
    expect(String(sc.notice)).toContain('TRY_CAST(col AS DOUBLE)');
    expect(contentText(result)).toContain('TRY_CAST(col AS DOUBLE)');
  });

  it('fails as cancelled when the caller aborts during the /api/views fallback on spill', async () => {
    const controller = new AbortController();
    const cancellation = new DOMException('Caller cancelled spill views', 'AbortError');
    serveHeaderlessWithViews(FDPT_ROWS, (request) => {
      controller.abort(cancellation);
      return hang(request);
    });

    await expect(
      queryDataset.handler(
        queryDataset.input.parse({
          domain: 'data.cityofnewyork.us',
          dataset_id: 'fdpt-nzk4',
          limit: 2,
        }),
        createMockContext({ errors: queryDataset.errors, signal: controller.signal }),
      ),
    ).rejects.toBe(cancellation);
  });
});

describe('deterministic column renaming and system-field preservation (#83)', () => {
  it.each(
    ['headers', 'views', 'neither'].flatMap((source) =>
      [false, true].map((reverse) => ({ source, reverse })),
    ),
  )(
    'keeps sparse collisions stable in SQL with $source, reverse=$reverse (#94)',
    async ({ source, reverse }) => {
      const stem = 'a'.repeat(63);
      const week = `${stem}week`;
      const flag = `${week}_flag`;
      const second = `${'a'.repeat(61)}_2`;
      const fields = [week, flag, 'foo', 'Foo', ':unseen', 'order'];
      const types = ['number', 'text', 'number', 'text', 'text', 'number'];
      const rows = [
        { [week]: '17', foo: '8' },
        { [flag]: 'no', Foo: 'case' },
      ];
      const page = reverse ? rows.toReversed() : rows;
      if (source === 'views')
        serveHeaderlessWithViews(
          page,
          () =>
            Response.json({
              id: 'ijzp-q8t2',
              columns: fields.map((fieldName, i) => ({ fieldName, dataTypeName: types[i] })),
            }),
          'ijzp-q8t2',
        );
      else
        serveSoda(
          page,
          source === 'headers'
            ? { 'X-SODA2-Fields': JSON.stringify(fields), 'X-SODA2-Types': JSON.stringify(types) }
            : {},
        );
      const result = await runToolContract(queryDataset, {
        domain: 'data.cityofchicago.org',
        dataset_id: 'ijzp-q8t2',
        limit: 1,
        ...(source === 'neither' ? { select: 'foo,Foo' } : {}),
      });
      const sc = result.structuredContent as Record<string, unknown>;
      const inferred = source === 'neither';
      const pairs = [[week, stem], [flag, second], inferred ? ['foo', 'foo_2'] : ['Foo', 'Foo_2']];
      for (const [field_name, canvas_name] of pairs) {
        expect(sc.canvas_renamed_columns).toContainEqual({ field_name, canvas_name });
        expect(contentText(result)).toContain(`\`${field_name}\` → \`${canvas_name}\``);
      }
      const id = String(sc.canvas_id);
      const schema = await describeTypes(id);
      expect(schema[stem]).toBe(inferred ? 'VARCHAR' : 'DOUBLE');
      expect(schema[second]).toBe('VARCHAR');
      expect(schema._unseen).toBeUndefined();
      expect(schema.order_).toBe(inferred ? undefined : 'DOUBLE');
      const values = await sql(
        id,
        `SELECT max(${stem}) as w, max(${second}) as f, max(foo) as a, max(foo_2) as b FROM ijzp_q8t2_rows`,
      );
      expect(values.rows).toEqual([
        inferred ? { w: '17', f: 'no', a: 'case', b: '8' } : { w: 17, f: 'no', a: 8, b: 'case' },
      ]);
    },
  );

  const CDC_FIELDS = ['question', 'group', 'group_flag', '_1997_1999', '_2009_2011'];
  const CDC_TYPES = ['text', 'text', 'text', 'number', 'number'];
  const CDC_ROWS = [
    { question: 'Asthma', group: 'Current asthma', _2009_2011: '8.4' },
    { question: 'Asthma', group: 'Current asthma', _2009_2011: '9.5' },
    { question: 'Asthma', group: 'Lifetime asthma', _2009_2011: '13.2' },
  ];

  const CHICAGO_SYS_ROWS = [
    {
      ':id': 'row-ypdh.cygz~vkgn',
      ':updated_at': '2024-12-18T05:30:11.670Z',
      inspection_id: '1068208',
    },
    {
      ':id': 'row-35sk-4mb3.ckhg',
      ':updated_at': '2024-12-18T05:30:11.670Z',
      inspection_id: '1072213',
    },
    {
      ':id': 'row-aaaa-bbbb.cccc',
      ':updated_at': '2024-12-19T00:00:00.000Z',
      inspection_id: '1072999',
    },
  ];

  it('stages CDC bbhn-4mdn renaming group -> group_, reports canvas_renamed_columns on both surfaces, and queries unquoted', async () => {
    serveSoda(
      CDC_ROWS,
      { 'X-SODA2-Fields': JSON.stringify(CDC_FIELDS), 'X-SODA2-Types': JSON.stringify(CDC_TYPES) },
      'bbhn-4mdn',
    );

    const result = await runToolContract(queryDataset, {
      domain: 'data.cdc.gov',
      dataset_id: 'bbhn-4mdn',
      limit: 2,
    });

    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.canvas_row_count).toBe(3);
    expect(sc.canvas_renamed_columns).toEqual([{ field_name: 'group', canvas_name: 'group_' }]);
    expect(String(sc.notice)).toContain('`group` → `group_`');
    const text = contentText(result);
    expect(text).toContain('**Renamed canvas columns:** `group` → `group_`');
    expect(text).toContain('`group` → `group_`');
    // Inline rows keep original key.
    expect((sc.rows as Record<string, unknown>[])[0]).toHaveProperty('group', 'Current asthma');

    expect(await describeTypes(String(sc.canvas_id))).toEqual({
      question: 'VARCHAR',
      group_: 'VARCHAR',
      _2009_2011: 'DOUBLE',
      group_flag: 'VARCHAR',
      _1997_1999: 'DOUBLE',
    });
    const grouped = await sql(
      String(sc.canvas_id),
      'SELECT group_, count(*) AS n, max(_2009_2011) AS hi FROM bbhn_4mdn_rows GROUP BY group_ ORDER BY hi DESC',
    );
    expect(grouped.rows).toEqual([
      { group_: 'Lifetime asthma', n: '1', hi: 13.2 },
      { group_: 'Current asthma', n: '2', hi: 9.5 },
    ]);
  });

  it('preserves explicitly selected :id and :updated_at on Chicago 4ijn-s7e5 (renamed to _id, _updated_at) while keeping inline rows untouched', async () => {
    serveSoda(
      CHICAGO_SYS_ROWS,
      {
        'X-SODA2-Fields': '[":id",":updated_at","inspection_id"]',
        'X-SODA2-Types': '["row_identifier","fixed_timestamp","number"]',
      },
      '4ijn-s7e5',
    );

    const result = await runToolContract(queryDataset, {
      domain: 'data.cityofchicago.org',
      dataset_id: '4ijn-s7e5',
      select: ':id, :updated_at, inspection_id',
      limit: 2,
    });

    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.canvas_renamed_columns).toEqual([
      { field_name: ':id', canvas_name: '_id' },
      { field_name: ':updated_at', canvas_name: '_updated_at' },
    ]);
    expect((sc.rows as Record<string, unknown>[])[0]).toMatchObject({
      ':id': 'row-ypdh.cygz~vkgn',
      ':updated_at': '2024-12-18T05:30:11.670Z',
    });
    expect(await describeTypes(String(sc.canvas_id))).toEqual({
      _id: 'VARCHAR',
      _updated_at: 'VARCHAR',
      inspection_id: 'DOUBLE',
    });
    const queried = await sql(
      String(sc.canvas_id),
      'SELECT _id, _updated_at, inspection_id FROM t_4ijn_s7e5_rows ORDER BY inspection_id ASC',
    );
    expect(queried.rows).toHaveLength(3);
    expect(queried.rows[0]).toEqual({
      _id: 'row-ypdh.cygz~vkgn',
      _updated_at: '2024-12-18T05:30:11.670Z',
      inspection_id: 1068208,
    });
  });

  it('stages a system-only select (:id, :updated_at) cleanly', async () => {
    const sysOnly = CHICAGO_SYS_ROWS.map(({ ':id': id, ':updated_at': u }) => ({
      ':id': id,
      ':updated_at': u,
    }));
    serveSoda(
      sysOnly,
      {
        'X-SODA2-Fields': '[":id",":updated_at"]',
        'X-SODA2-Types': '["row_identifier","fixed_timestamp"]',
      },
      '4ijn-s7e5',
    );

    const result = await runToolContract(queryDataset, {
      domain: 'data.cityofchicago.org',
      dataset_id: '4ijn-s7e5',
      select: ':id, :updated_at',
      limit: 1,
    });

    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.canvas_row_count).toBe(3);
    expect(await describeTypes(String(sc.canvas_id))).toEqual({
      _id: 'VARCHAR',
      _updated_at: 'VARCHAR',
    });
    const rows = await sql(String(sc.canvas_id), 'SELECT _id, _updated_at FROM t_4ijn_s7e5_rows');
    expect(rows.rows).toHaveLength(3);
  });

  it('keeps usable names first and deterministically renames collisions, catalog names, >63-char prefixes, punctuation, digits, empty names, and all-null reserved numbers — all queryable unquoted', async () => {
    const p63 = 'a'.repeat(63);
    const p64 = 'a'.repeat(64);
    const p65 = 'a'.repeat(65);
    const d63 = `1${'b'.repeat(62)}`;
    const row = (i: number): Record<string, unknown> => ({
      group: `g${i}`,
      group_: `gu${i}`,
      Group: `G${i}`,
      ':id': `sys${i}`,
      _id: `keep${i}`,
      foo: `f1_${i}`,
      Foo: `f2_${i}`,
      FOO: `f3_${i}`,
      pg_tables: `pt${i}`,
      duckdb_tables: `dt${i}`,
      information_schema: `is${i}`,
      [p63]: `len63_${i}`,
      [p64]: `len64_${i}`,
      [p65]: `len65_${i}`,
      'col-1': `c1_${i}`,
      'a b': `ab_${i}`,
      '1st': `d1_${i}`,
      [d63]: `d63_${i}`,
      '': `empty_${i}`,
      '!!!': `bang_${i}`,
      ':@computed_region_awaf_s7ux': String(i),
    });
    const rows = [row(1), row(2), row(3)];
    const allFields = [...Object.keys(rows[0]!), 'order'];
    const allTypes = allFields.map((f) => (f === 'order' ? 'number' : 'text'));
    serveSoda(rows, {
      'X-SODA2-Fields': JSON.stringify(allFields),
      'X-SODA2-Types': JSON.stringify(allTypes),
    });

    const result = await runToolContract(queryDataset, {
      domain: 'data.cityofchicago.org',
      dataset_id: 'ijzp-q8t2',
      limit: 1,
    });

    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as Record<string, unknown>;
    const renamed = sc.canvas_renamed_columns as Array<{ field_name: string; canvas_name: string }>;
    const byOrig = new Map(renamed.map((r) => [r.field_name, r.canvas_name]));

    // Usable existing names stayed put (not in canvas_renamed_columns).
    expect(byOrig.has('group_')).toBe(false);
    expect(byOrig.has('_id')).toBe(false);
    expect(byOrig.has('foo')).toBe(false);
    expect(byOrig.has(p63)).toBe(false);
    // Computed region excluded.
    expect(byOrig.has(':@computed_region_awaf_s7ux')).toBe(false);

    // Deterministic Pass 2 mappings.
    expect(byOrig.get('group')).toBe('group_2');
    expect(byOrig.get('Group')).toBe('Group_3');
    expect(byOrig.get(':id')).toBe('_id_2');
    expect(byOrig.get('Foo')).toBe('Foo_2');
    expect(byOrig.get('FOO')).toBe('FOO_3');
    expect(byOrig.get('pg_tables')).toBe('pg_tables_');
    expect(byOrig.get('duckdb_tables')).toBe('duckdb_tables_');
    expect(byOrig.get('information_schema')).toBe('information_schema_');
    expect(byOrig.get(p64)).toBe(`${'a'.repeat(61)}_2`);
    expect(byOrig.get(p65)).toBe(`${'a'.repeat(61)}_3`);
    expect(byOrig.get('col-1')).toBe('col_1');
    expect(byOrig.get('a b')).toBe('a_b');
    expect(byOrig.get('1st')).toBe('_1st');
    expect(byOrig.get(d63)).toBe(`_1${'b'.repeat(61)}`);
    expect(byOrig.get('')).toBe('col');
    expect(byOrig.get('!!!')).toBe('col_2');
    expect(byOrig.get('order')).toBe('order_');

    // All-null reserved number column promoted to DOUBLE by original field_name.
    const types = await describeTypes(String(sc.canvas_id));
    expect(types.order_).toBe('DOUBLE');
    expect(types).not.toHaveProperty(':@computed_region_awaf_s7ux');

    // Every single staged column is queryable unquoted through socrata_dataframe_query (denySystemCatalogs: true)!
    const colList = Object.keys(types).join(', ');
    const queried = await sql(String(sc.canvas_id), `SELECT ${colList} FROM ijzp_q8t2_rows`);
    expect(queried.rows).toHaveLength(3);
  });

  it('skips staging cleanly without acquiring a canvas when only :@computed_region_* columns remain', async () => {
    const rows = [
      { ':@computed_region_awaf_s7ux': '40' },
      { ':@computed_region_awaf_s7ux': '41' },
      { ':@computed_region_awaf_s7ux': '42' },
    ];
    serveSoda(rows, {
      'X-SODA2-Fields': '[":@computed_region_awaf_s7ux"]',
      'X-SODA2-Types': '["number"]',
    });
    const acquire = vi.spyOn(canvas, 'acquire');

    const result = await runToolContract(queryDataset, {
      domain: 'data.cityofchicago.org',
      dataset_id: 'ijzp-q8t2',
      select: ':@computed_region_awaf_s7ux',
      limit: 1,
    });

    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.rows).toEqual([rows[0]]);
    expect(sc).not.toHaveProperty('canvas_id');
    expect(sc).not.toHaveProperty('table_name');
    expect(sc).not.toHaveProperty('canvas_renamed_columns');
    expect(String(sc.notice)).toContain('computed-region');
    expect(contentText(result)).toContain('computed-region');
    expect(acquire).not.toHaveBeenCalled();
  });

  it('combines #80 headerless views fallback + #83 renamed reserved number column + offset > 0 spill', async () => {
    const rows = [
      { id: '1', group: 'A' },
      { id: '2', group: 'B' },
      { id: '3', group: 'C' },
      { id: '4', group: 'D' },
    ];
    serveHeaderlessWithViews(rows, () =>
      Response.json({
        id: 'fdpt-nzk4',
        columns: [
          { fieldName: 'id', dataTypeName: 'number' },
          { fieldName: 'group', dataTypeName: 'text' },
          { fieldName: 'order', dataTypeName: 'number' },
        ],
      }),
    );

    const result = await runToolContract(queryDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: 'fdpt-nzk4',
      limit: 1,
      offset: 1,
    });

    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.canvas_offset).toBe(1);
    expect(sc.canvas_row_count).toBe(3);
    expect(sc.canvas_renamed_columns).toEqual([
      { field_name: 'group', canvas_name: 'group_' },
      { field_name: 'order', canvas_name: 'order_' },
    ]);
    expect(await describeTypes(String(sc.canvas_id))).toEqual({
      id: 'DOUBLE',
      group_: 'VARCHAR',
      order_: 'DOUBLE',
    });
    const queried = await sql(
      String(sc.canvas_id),
      'SELECT min(id) AS lo, count(order_) AS ord_cnt, count(group_) AS grp_cnt FROM fdpt_nzk4_rows',
    );
    expect(queried.rows[0]).toEqual({ lo: 2, ord_cnt: '0', grp_cnt: '3' });
  });

  it('renames all 47 additional DuckDB 2.0 reserved keywords and current_schema while keeping non-reserved lookalikes unrenamed (#83)', async () => {
    const reserved = [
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
      'current_schema',
    ];
    const safeControls = ['description', 'tables', 'format', 'value'];
    const makeRow = (n: number): Record<string, string> => {
      const row: Record<string, string> = {};
      for (const col of [...reserved, ...safeControls]) row[col] = `${col}_${n}`;
      return row;
    };
    const allKeys = [...reserved, ...safeControls];
    serveSoda(
      [makeRow(1), makeRow(2), makeRow(3)],
      {
        'X-SODA2-Fields': JSON.stringify(allKeys),
        'X-SODA2-Types': JSON.stringify(allKeys.map(() => 'text')),
      },
      'bbhn-4mdn',
    );

    const result = await runToolContract(queryDataset, {
      domain: 'data.cdc.gov',
      dataset_id: 'bbhn-4mdn',
      limit: 1,
    });

    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as Record<string, unknown>;
    const renamed = sc.canvas_renamed_columns as { field_name: string; canvas_name: string }[];
    expect(renamed).toEqual(reserved.map((k) => ({ field_name: k, canvas_name: `${k}_` })));
    // Non-reserved lookalikes stay untouched.
    const types = await describeTypes(String(sc.canvas_id));
    for (const safe of safeControls) {
      expect(types).toHaveProperty(safe, 'VARCHAR');
    }
    // Every single column queries unquoted under denySystemCatalogs: true.
    const colsSql = [...reserved.map((k) => `${k}_`), ...safeControls].join(', ');
    const queried = await sql(
      String(sc.canvas_id),
      `SELECT ${colsSql} FROM bbhn_4mdn_rows LIMIT 1`,
    );
    expect(queried.rows).toHaveLength(1);
    expect(queried.rows[0]).toMatchObject({
      desc_: 'desc_1',
      table_: 'table_1',
      current_schema_: 'current_schema_1',
      description: 'description_1',
    });
  });
});
