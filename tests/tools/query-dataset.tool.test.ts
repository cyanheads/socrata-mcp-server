/**
 * @fileoverview Tests for the query-dataset tool.
 * @module tests/tools/query-dataset.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { DataCanvas } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import MarkdownIt from 'markdown-it';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryDataset } from '@/mcp-server/tools/definitions/query-dataset.tool.js';
import { setCanvas } from '@/services/canvas-accessor.js';
import { contentText } from './content-text.js';
import { readCodeEcho } from './read-code-echo.js';

vi.mock('@/services/socrata/socrata-service.js', () => ({
  getSocrataService: vi.fn(),
}));

/**
 * The server config the tool reads — SOCRATA_CLAMP_LIMITS among it, which the
 * `limit` schema reads on each parse and emission. Each test starts with
 * clamping on.
 */
const serverConfig = vi.hoisted(() => ({ defaultDomain: 'data.seattle.gov', clampLimits: true }));

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => serverConfig,
  activeServerConfig: () => serverConfig,
}));

import { getSocrataService } from '@/services/socrata/socrata-service.js';

const mockQueryDataset = vi.fn();
const mockFetchStagingRows = vi.fn();
const mockFetchViewsFieldTypes = vi.fn();
const mockService = {
  queryDataset: mockQueryDataset,
  fetchStagingRows: mockFetchStagingRows,
  fetchViewsFieldTypes: mockFetchViewsFieldTypes,
};

beforeEach(() => {
  vi.clearAllMocks();
  serverConfig.clampLimits = true;
  (getSocrataService as ReturnType<typeof vi.fn>).mockReturnValue(mockService);
  // Default: nothing to stage unless a canvas test supplies rows.
  mockFetchStagingRows.mockResolvedValue([]);
  mockFetchViewsFieldTypes.mockResolvedValue(undefined);
});

afterEach(() => {
  setCanvas(undefined);
});

const UNIQUE_ORDER_PAGING =
  'Keep one unique order across offset pages (tie-break with :id for plain rows where available, all grouping expressions for grouped queries, or all distinct projected values for SELECT DISTINCT; restart at offset 0 if adding or changing order, and note live updates can still shift pages).';

const SEARCH_ADVICE = `Search ($q) matches tokens, including some numeric values. Case variants and some word forms can match, but partial words, accents and inflections can change results. Common stop words may be ignored. Try alternate spellings separately, or replace search with a substring filter on a text field, e.g. where="caseless_contains(dba_name, 'mcdon')". This ignores case but still distinguishes accents.`;

const LIMIT_PAGING_DESC =
  'Use with offset and one unique order for pagination (:id for plain rows where available, all grouping expressions for grouped queries, or all distinct projected values for SELECT DISTINCT; live updates can still shift pages).';

const LIMIT_SPILL_DESC =
  'When the server has a canvas and more rows match past a full page, up to stage_limit matching rows (default 50,000) starting at offset are staged on it whatever the limit — pass offset 0 to stage from the start, a small limit (e.g. 10) to stage a large match without a large inline page, or stage false to return the page without staging.';

/** The text of a `format()` result. */
function formatText(output: Parameters<NonNullable<typeof queryDataset.format>>[0]): string {
  return (queryDataset.format!(output)[0] as { text?: string }).text ?? '';
}

describe('queryDataset', () => {
  it('escapes Markdown in an empty-result WHERE notice without changing the executed query', async () => {
    const ctx = createMockContext({ errors: queryDataset.errors });
    mockQueryDataset.mockResolvedValue({
      rows: [],
      rowCount: 0,
      domain: 'data.seattle.gov',
      assembledQuery: "$where=name='*none*'",
    });
    const result = await queryDataset.handler(
      queryDataset.input.parse({ dataset_id: 'kzjm-xkqj', where: "name='*none*'" }),
      ctx,
    );
    expect(result.assembled_query).toBe("$where=name='*none*'");
    expect(getEnrichment(ctx).notice).toBe(
      'No rows returned for dataset "kzjm-xkqj" with WHERE name=\'\\*none\\*\'. Broaden where to match more rows. If filtering a text column, = and contains() are case-sensitive: check stored values with select="col, count(*) as n" and group="col", or use caseless_eq(col, \'value\') or caseless_contains(col, \'value\').',
    );
    expect(mockQueryDataset.mock.calls[0]?.[0].where).toBe("name='*none*'");
  });

  it('states that SoQL takes the API field name in the description and clause describes (#29)', () => {
    expect(queryDataset.description).toContain('API field name');
    const { shape } = queryDataset.input;
    for (const clause of [shape.select, shape.where, shape.group, shape.order]) {
      expect(clause.description).toMatch(/field names?/);
    }
    expect(queryDataset.errors?.find((e) => e.reason === 'soql_error')?.recovery).toContain(
      'field_name',
    );
  });

  it('rejects a malformed dataset ID at input validation, naming the four-by-four form', () => {
    const parsed = queryDataset.input.safeParse({ dataset_id: 'not-valid!!' });

    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues).toEqual([
      expect.objectContaining({
        path: ['dataset_id'],
        message: expect.stringContaining('four-by-four'),
      }),
    ]);
  });

  it('returns rows and assembled query for valid input', async () => {
    const ctx = createMockContext({ errors: queryDataset.errors });
    mockQueryDataset.mockResolvedValue({
      rows: [{ incident_type: 'Theft', year: '2023' }],
      rowCount: 1,
      domain: 'data.seattle.gov',
      assembledQuery: '$where=year=2023 $limit=100',
    });

    const input = queryDataset.input.parse({
      dataset_id: 'kzjm-xkqj',
      where: 'year=2023',
    });
    const result = await queryDataset.handler(input, ctx);

    expect(result.rows).toHaveLength(1);
    expect(result.row_count).toBe(1);
    expect(result.assembled_query).toBe('$where=year=2023 $limit=100');
    expect(result.domain).toBe('data.seattle.gov');
    expect(result.dataset_id).toBe('kzjm-xkqj');
  });

  it('includes total_count when result is truncated', async () => {
    const ctx = createMockContext({ errors: queryDataset.errors });
    mockQueryDataset.mockResolvedValue({
      rows: Array.from({ length: 100 }, (_, i) => ({ id: String(i) })),
      rowCount: 100,
      domain: 'data.seattle.gov',
      totalCount: 5000,
      assembledQuery: '$limit=100',
    });

    const input = queryDataset.input.parse({ dataset_id: 'abcd-1234', limit: 100 });
    const result = await queryDataset.handler(input, ctx);

    expect(result.total_count).toBe(5000);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.truncated).toBe(true);
    expect(String(enrichment.notice)).toContain('exact count in total_count');
  });

  describe('total_count and truncated follow the recount (#11, #50)', () => {
    const groupedInput = {
      dataset_id: 'ijzp-q8t2',
      select: 'primary_type, count(*) as n',
      group: 'primary_type',
      limit: 5,
    };

    /** A grouped page of five groups, with the service's recount when it produced one. */
    function groupedPage(totalCount?: number) {
      mockQueryDataset.mockResolvedValue({
        rows: Array.from({ length: 5 }, (_, i) => ({ primary_type: `TYPE_${i}`, n: String(i) })),
        rowCount: 5,
        domain: 'data.cityofchicago.org',
        ...(totalCount != null ? { totalCount } : {}),
        assembledQuery: '$select=primary_type, count(*) as n $group=primary_type $limit=5',
      });
    }

    it('reports the group count of a grouped query at the limit as total_count', async () => {
      groupedPage(34);

      const result = await runToolContract(queryDataset, groupedInput);

      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc.total_count).toBe(34);
      expect(sc.truncated).toBe(true);
      expect(sc.notice).toBe(
        `Rows filled the limit — more rows may match (exact count in total_count). Page with offset or raise limit (max 5000). ${UNIQUE_ORDER_PAGING}`,
      );
      expect(contentText(result)).toContain(
        '_Total matching rows: 34 — paginate with offset using one unique order, or narrow the query._',
      );
    });

    it('claims no exact count when the recount failed (#11)', async () => {
      groupedPage();

      const result = await runToolContract(queryDataset, groupedInput);

      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc).not.toHaveProperty('total_count');
      expect(sc.truncated).toBe(true);
      expect(sc.notice).toBe(
        `Rows filled the limit — more rows may match. Page with offset or raise limit (max 5000). ${UNIQUE_ORDER_PAGING}`,
      );
      expect(contentText(result)).not.toContain('total_count');
      expect(contentText(result)).not.toContain('Total matching rows');
    });

    it('reports no total_count, truncated, notice, or spill when the count equals the rows returned (#50 repro 2)', async () => {
      mockQueryDataset.mockResolvedValue({
        rows: [{ n: '294578' }],
        rowCount: 1,
        domain: 'data.cityofnewyork.us',
        totalCount: 1,
        assembledQuery: '$select=count(*) as n $limit=1',
      });
      const registerTable = vi.fn();
      setCanvas({
        acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas1234', registerTable }),
      } as unknown as DataCanvas);

      const result = await runToolContract(queryDataset, {
        domain: 'data.cityofnewyork.us',
        dataset_id: '43nn-pn8j',
        select: 'count(*) as n',
        limit: 1,
      });

      const sc = result.structuredContent as Record<string, unknown>;
      for (const key of ['total_count', 'truncated', 'notice', 'shown', 'cap', 'canvas_id']) {
        expect(sc).not.toHaveProperty(key);
      }
      expect(mockFetchStagingRows).not.toHaveBeenCalled();
      expect(registerTable).not.toHaveBeenCalled();
      expect(contentText(result)).not.toContain('Total matching rows');
      expect(contentText(result)).not.toContain('Rows filled the limit');
    });

    it('keeps total_count but neither truncated nor a spill on the last page of an offset walk', async () => {
      mockQueryDataset.mockResolvedValue({
        rows: [{ camis: '1' }, { camis: '2' }],
        rowCount: 2,
        domain: 'data.cityofnewyork.us',
        totalCount: 108_992,
        assembledQuery: "$where=boro='Manhattan' $limit=2 $offset=108990",
      });
      const registerTable = vi.fn();
      setCanvas({
        acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas1234', registerTable }),
      } as unknown as DataCanvas);

      const result = await runToolContract(queryDataset, {
        domain: 'data.cityofnewyork.us',
        dataset_id: '43nn-pn8j',
        where: "boro='Manhattan'",
        limit: 2,
        offset: 108_990,
      });

      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc.total_count).toBe(108_992);
      for (const key of ['truncated', 'notice', 'canvas_id']) {
        expect(sc).not.toHaveProperty(key);
      }
      expect(mockFetchStagingRows).not.toHaveBeenCalled();
      expect(contentText(result)).toContain('_Total matching rows: 108,992 — ');
    });
  });

  describe('an empty page past offset 0 (#52)', () => {
    /** An empty page at `offset`, with the service's recount when it produced one. */
    function emptyPage(offset: number, totalCount?: number) {
      mockQueryDataset.mockResolvedValue({
        rows: [],
        rowCount: 0,
        domain: 'data.cityofnewyork.us',
        ...(totalCount != null ? { totalCount } : {}),
        assembledQuery: `$where=boro='Manhattan' $limit=2 $offset=${offset}`,
      });
    }

    const args = (offset: number, where = "boro='Manhattan'") => ({
      domain: 'data.cityofnewyork.us',
      dataset_id: '43nn-pn8j',
      where,
      limit: 2,
      offset,
    });

    it('names the offset as past the end of the counted rows and returns the count', async () => {
      emptyPage(999_999, 108_992);

      const result = await runToolContract(queryDataset, args(999_999));

      const notice = `The offset 999999 is past the end of the 108992 matching rows. Page with an offset below 108992. ${UNIQUE_ORDER_PAGING}`;
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc.total_count).toBe(108_992);
      expect(sc.notice).toBe(notice);
      expect(sc).not.toHaveProperty('truncated');
      const text = contentText(result);
      expect(text).toContain(`> ${notice}`);
      expect(text).toContain(
        '_Total matching rows: 108,992 — paginate with offset using one unique order, or narrow the query._',
      );
      expect(text).not.toContain('Check field names');
    });

    it('uses the singular for a match of one row', async () => {
      emptyPage(2, 1);

      const result = await runToolContract(queryDataset, args(2));

      expect((result.structuredContent as Record<string, unknown>).notice).toBe(
        `The offset 2 is past the end of the 1 matching row. Page with an offset below 1. ${UNIQUE_ORDER_PAGING}`,
      );
    });

    it('says the offset may be past the end when the rows could not be counted', async () => {
      emptyPage(50);

      const result = await runToolContract(queryDataset, args(50));

      const notice = `No rows returned at offset 50; the offset may be past the end of the matching rows, which could not be counted. Rerun with offset 0 to tell that apart from a filter that matches nothing. ${UNIQUE_ORDER_PAGING}`;
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc).not.toHaveProperty('total_count');
      expect(sc.notice).toBe(notice);
      expect(contentText(result)).toContain(`> ${notice}`);
    });

    it('keeps the filter-review notice, without a total, when the count is zero', async () => {
      emptyPage(10, 0);

      const result = await runToolContract(queryDataset, args(10, "boro='Atlantis'"));

      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc).not.toHaveProperty('total_count');
      expect(sc.notice).toBe(
        'No rows returned for dataset "43nn-pn8j" with WHERE boro=\'Atlantis\'. Broaden where to match more rows. If filtering a text column, = and contains() are case-sensitive: check stored values with select="col, count(*) as n" and group="col", or use caseless_eq(col, \'value\') or caseless_contains(col, \'value\').',
      );
    });

    it('keeps the filter-review notice byte-identical at offset 0', async () => {
      emptyPage(0);

      const result = await runToolContract(queryDataset, args(0, "boro='Atlantis'"));

      expect((result.structuredContent as Record<string, unknown>).notice).toBe(
        'No rows returned for dataset "43nn-pn8j" with WHERE boro=\'Atlantis\'. Broaden where to match more rows. If filtering a text column, = and contains() are case-sensitive: check stored values with select="col, count(*) as n" and group="col", or use caseless_eq(col, \'value\') or caseless_contains(col, \'value\').',
      );
    });
  });

  describe('empty-result clause-aware notices and case-sensitive text guidance (#84)', () => {
    const markdownIt = new MarkdownIt();
    const BASE = { domain: 'data.cityofnewyork.us', dataset_id: '43nn-pn8j', limit: 3 };

    function emptyResult(totalCount?: number) {
      mockQueryDataset.mockResolvedValue({
        rows: [],
        rowCount: 0,
        domain: 'data.cityofnewyork.us',
        ...(totalCount != null ? { totalCount } : {}),
        assembledQuery: '$limit=3',
      });
    }

    it('documents case-sensitive text filters (= and contains()) and caseless_eq/caseless_contains in where description', () => {
      const desc = queryDataset.input.shape.where.description ?? '';
      expect(desc).toContain('case-sensitive');
      expect(desc).toContain('contains()');
      expect(desc).toContain('caseless_eq');
      expect(desc).toContain('caseless_contains');
      // Existing caveats and examples remain intact.
      expect(desc).toContain('field_name from socrata_get_dataset');
      expect(desc).toContain('year=2023');
      expect(desc).toContain("year='2023'");
      expect(desc).toContain('starts_with()');
    });

    it.each([
      ['text filter', "boro='MANHATTAN'"],
      ['numeric filter', 'score > 99999'],
      ['quoted ISO date filter', "inspection_date >= '2099-01-01'"],
    ])(
      'where alone (%s) gives conditional text-case advice without blaming syntax or inferring column types',
      async (_label, where) => {
        emptyResult();
        const result = await runToolContract(queryDataset, { ...BASE, where });
        const notice = String((result.structuredContent as Record<string, unknown>).notice ?? '');
        const text = contentText(result);

        expect(notice).toBe(
          `No rows returned for dataset "43nn-pn8j" with WHERE ${where}. Broaden where to match more rows. If filtering a text column, = and contains() are case-sensitive: check stored values with select="col, count(*) as n" and group="col", or use caseless_eq(col, 'value') or caseless_contains(col, 'value').`,
        );
        expect(notice).not.toContain('Check field names and quoting');
        expect(text).toContain(`> ${notice}`);
        expect(text).toContain('count(*)');
        expect(text).not.toContain('count(\\*)');
      },
    );

    it.each(['mcdon', 'café', 'the', '2469629'])(
      'explains token search and accent-sensitive substring alternatives for %s (#102)',
      async (search) => {
        emptyResult();
        const result = await runToolContract(queryDataset, { ...BASE, search });
        for (const surface of [
          queryDataset.input.shape.search.description,
          String((result.structuredContent as Record<string, unknown>).notice),
          contentText(result),
        ]) {
          expect(surface).toMatch(/token/i);
          expect(surface).toContain('partial words');
          expect(surface).toContain('stop words');
          expect(surface).toContain('numeric');
          expect(surface).toContain('alternate spellings');
          expect(surface).toContain('replace search');
          expect(surface).toContain("caseless_contains(dba_name, 'mcdon')");
          expect(surface).toContain('distinguishes accents');
        }
      },
    );

    it('search alone echoes search and suggests broader terms or where without text-case advice', async () => {
      emptyResult();
      const result = await runToolContract(queryDataset, { ...BASE, search: 'nonexistentxyz' });
      const notice = String((result.structuredContent as Record<string, unknown>).notice ?? '');
      const text = contentText(result);

      expect(notice).toBe(
        `No rows returned for dataset "43nn-pn8j" with search "nonexistentxyz". ${SEARCH_ADVICE}`,
      );
      expect(notice).not.toContain('Check field names');
      expect(notice).not.toContain('caseless_eq');
      expect(notice).not.toContain('having');
      expect(text).toContain(`> ${notice}`);
    });

    it.each([
      [
        'grouped having',
        { select: 'boro, count(*) as n', group: 'boro', having: 'count(*) > 999999' },
      ],
      [
        'aggregate-only having without group',
        { select: 'count(*) as n', having: 'count(*) > 999999' },
      ],
    ])(
      'having alone (%s) echoes escaped HAVING and suggests relaxing or removing having',
      async (_label, clauses) => {
        emptyResult();
        const result = await runToolContract(queryDataset, { ...BASE, ...clauses });
        const notice = String((result.structuredContent as Record<string, unknown>).notice ?? '');
        const text = contentText(result);

        expect(notice).toBe(
          'No rows returned for dataset "43nn-pn8j" with HAVING count(\\*) > 999999. Relax or remove having to inspect the aggregated results.',
        );
        expect(notice).not.toContain('Check field names');
        expect(notice).not.toContain('caseless_eq');
        expect(notice).not.toContain('search');
        expect(text).toContain(`> ${notice}`);
      },
    );

    it('where + search echoes both, advises testing separately, and includes conditional text-case advice', async () => {
      emptyResult();
      const result = await runToolContract(queryDataset, {
        ...BASE,
        where: "boro='MANHATTAN'",
        search: 'pizza',
      });
      const notice = String((result.structuredContent as Record<string, unknown>).notice ?? '');
      const text = contentText(result);

      expect(notice).toBe(
        `No rows returned for dataset "43nn-pn8j" with WHERE boro='MANHATTAN' and search "pizza". Test the filters separately, broaden where, or try broader search terms. If filtering a text column in where, = and contains() are case-sensitive: check stored values with select="col, count(*) as n" and group="col", or use caseless_eq(col, 'value') or caseless_contains(col, 'value'). ${SEARCH_ADVICE}`,
      );
      expect(notice).not.toContain('having');
      expect(text).toContain(`> ${notice}`);
    });

    it('where + having echoes both, advises testing separately, and includes conditional text-case advice', async () => {
      emptyResult();
      const result = await runToolContract(queryDataset, {
        ...BASE,
        select: 'boro, count(*) as n',
        where: "boro='MANHATTAN'",
        group: 'boro',
        having: 'count(*) > 10',
      });
      const notice = String((result.structuredContent as Record<string, unknown>).notice ?? '');
      const text = contentText(result);

      expect(notice).toBe(
        'No rows returned for dataset "43nn-pn8j" with WHERE boro=\'MANHATTAN\' and HAVING count(\\*) > 10. Test the filters separately, broaden where, or relax having. If filtering a text column in where, = and contains() are case-sensitive: check stored values with select="col, count(*) as n" and group="col", or use caseless_eq(col, \'value\') or caseless_contains(col, \'value\').',
      );
      expect(notice).not.toContain('search');
      expect(text).toContain(`> ${notice}`);
    });

    it('search + having echoes both and omits where text-case advice', async () => {
      emptyResult();
      const result = await runToolContract(queryDataset, {
        ...BASE,
        select: 'boro, count(*) as n',
        search: 'pizza',
        group: 'boro',
        having: 'count(*) > 10',
      });
      const notice = String((result.structuredContent as Record<string, unknown>).notice ?? '');
      const text = contentText(result);

      expect(notice).toBe(
        `No rows returned for dataset "43nn-pn8j" with search "pizza" and HAVING count(\\*) > 10. Test the filters separately, try broader search terms, or relax having. ${SEARCH_ADVICE}`,
      );
      expect(notice).not.toContain('caseless_eq');
      expect(notice).not.toContain('broaden where');
      expect(text).toContain(`> ${notice}`);
    });

    it('where + search + having echoes all three and combines every applicable lever', async () => {
      emptyResult();
      const result = await runToolContract(queryDataset, {
        ...BASE,
        select: 'boro, count(*) as n',
        where: "boro='MANHATTAN'",
        search: 'pizza',
        group: 'boro',
        having: 'count(*) > 10',
      });
      const notice = String((result.structuredContent as Record<string, unknown>).notice ?? '');
      const text = contentText(result);

      expect(notice).toBe(
        `No rows returned for dataset "43nn-pn8j" with WHERE boro='MANHATTAN', search "pizza", and HAVING count(\\*) > 10. Test the filters separately, broaden where, try broader search terms, or relax having. If filtering a text column in where, = and contains() are case-sensitive: check stored values with select="col, count(*) as n" and group="col", or use caseless_eq(col, 'value') or caseless_contains(col, 'value'). ${SEARCH_ADVICE}`,
      );
      expect(text).toContain(`> ${notice}`);
    });

    it.each([
      ['no clauses', {}],
      ['group only (no filter)', { select: 'boro, count(*) as n', group: 'boro' }],
      ['whitespace-only filter clauses', { where: '   ', search: '\t\n', having: '  ' }],
    ])('unfiltered (%s) omits filter-broadening and text-case advice', async (_label, clauses) => {
      emptyResult();
      const result = await runToolContract(queryDataset, { ...BASE, ...clauses });
      const notice = String((result.structuredContent as Record<string, unknown>).notice ?? '');
      const text = contentText(result);

      expect(notice).toBe('No rows returned for dataset "43nn-pn8j".');
      expect(notice).not.toContain('Check field names');
      expect(notice).not.toContain('caseless_eq');
      expect(notice).not.toContain('broaden');
      expect(text).toContain(`> ${notice}`);
    });

    it('treats whitespace-only sibling clauses as absent when paired with an active filter', async () => {
      emptyResult();
      const result = await runToolContract(queryDataset, {
        ...BASE,
        where: '   ',
        search: 'bicycle',
        having: ' \n ',
      });
      const notice = String((result.structuredContent as Record<string, unknown>).notice ?? '');

      expect(notice).toBe(
        `No rows returned for dataset "43nn-pn8j" with search "bicycle". ${SEARCH_ADVICE}`,
      );
    });

    it('falls through to clause-aware zero-row notice at offset > 0 when totalCount === 0', async () => {
      emptyResult(0);
      const result = await runToolContract(queryDataset, {
        ...BASE,
        search: 'nonexistentxyz',
        offset: 10,
      });
      const sc = result.structuredContent as Record<string, unknown>;

      expect(sc).not.toHaveProperty('total_count');
      expect(sc.notice).toBe(
        `No rows returned for dataset "43nn-pn8j" with search "nonexistentxyz". ${SEARCH_ADVICE}`,
      );
    });

    it.each([
      [
        'where',
        {
          where:
            "boro='*bad*' _u_ [link](https://evil.test) `code` <b>x</b>\n# heading\n- item\n\n> quote",
        },
      ],
      [
        'search',
        {
          search:
            '*bad* _u_ [link](https://evil.test) `code` <b>x</b>\n# heading\n- item\n\n> quote',
        },
      ],
      [
        'having',
        { having: 'count(*) > 1 /* [link](https://evil.test) */\n# heading\n- item\n\n> quote' },
      ],
      [
        'all three combined',
        {
          where: "boro='*a*'\n# h1",
          search: '[x](https://evil.test)\n- b',
          having: 'count(*) > 1\n> q',
        },
      ],
    ])(
      'escapes Markdown-hostile and multiline %s clauses so CommonMark parses the notice as one plain blockquote with count(*) intact',
      async (_label, clauses) => {
        emptyResult();
        const result = await runToolContract(queryDataset, { ...BASE, ...clauses });
        const trailerBlock = result.content.at(-1);
        expect(trailerBlock?.type).toBe('text');
        const trailer = (trailerBlock as { text: string }).text;

        const tokens = markdownIt.parse(trailer, {});
        // Exactly one blockquote wrapping one paragraph — no injected headings, lists, nested quotes, or rules.
        expect(tokens.map((t) => t.type)).toEqual([
          'blockquote_open',
          'paragraph_open',
          'inline',
          'paragraph_close',
          'blockquote_close',
        ]);
        const inlineChildren = tokens[2]?.children ?? [];
        const activeSyntax = inlineChildren.filter(
          (c) => c.type !== 'text' && c.type !== 'hardbreak' && c.type !== 'softbreak',
        );
        expect(activeSyntax).toEqual([]);
        const renderedPlain = inlineChildren
          .map((c) => (c.type === 'text' ? c.content : '\n'))
          .join('');
        if ('where' in clauses && clauses.where) {
          expect(renderedPlain).toContain(`WHERE ${clauses.where}`);
          expect(renderedPlain).toContain('select="col, count(*) as n"');
          expect(renderedPlain).not.toContain('count(\\*)');
        }
        if ('search' in clauses && clauses.search) {
          expect(renderedPlain).toContain(`search "${clauses.search}"`);
        }
        if ('having' in clauses && clauses.having) {
          expect(renderedPlain).toContain(`HAVING ${clauses.having}`);
        }
      },
    );
  });

  it('strips Socrata system columns from the canvas projection but keeps them in inline rows', async () => {
    const ctx = createMockContext({ errors: queryDataset.errors });
    // Sparse SODA shape: system keys appear on some rows only.
    const rows = Array.from({ length: 5 }, (_, i) => ({
      id: String(i),
      primary_type: 'THEFT',
      ...(i % 2 === 0 ? { ':@computed_region_awaf_s7ux': String(40 + i) } : {}),
    }));
    // Inline page keeps system columns; the staging request feeds the canvas.
    mockQueryDataset.mockResolvedValue({
      rows,
      rowCount: 5,
      domain: 'data.seattle.gov',
      assembledQuery: '$limit=5',
    });
    mockFetchStagingRows.mockResolvedValue(rows);
    const registerTable = vi.fn().mockResolvedValue({ tableName: 'ijzp_q8t2_rows', rowCount: 5 });
    const mockCanvas = {
      acquire: vi.fn().mockResolvedValue({ canvasId: 'abc1234567', isNew: true, registerTable }),
    };
    setCanvas(mockCanvas as unknown as DataCanvas);

    const input = queryDataset.input.parse({ dataset_id: 'ijzp-q8t2', limit: 5 });
    const result = await queryDataset.handler(input, ctx);

    // Spilled — table registered under the dataset-derived name.
    expect(registerTable).toHaveBeenCalledTimes(1);
    expect(registerTable.mock.calls[0]?.[0]).toBe('ijzp_q8t2_rows');
    // Canvas projection carries no `:`-prefixed keys.
    const spilled = registerTable.mock.calls[0]?.[1] as Record<string, unknown>[];
    expect(spilled).toHaveLength(5);
    expect(spilled.every((row) => Object.keys(row).every((k) => !k.startsWith(':')))).toBe(true);
    expect(spilled[0]).toEqual({ id: '0', primary_type: 'THEFT' });
    // Inline rows keep every column, system keys included.
    expect(result.rows[0]!).toHaveProperty(':@computed_region_awaf_s7ux');
    expect(result.canvas_id).toBe('abc1234567');
    expect(result.canvas_row_count).toBe(5);
  });

  it('stages the wider matching set on the canvas, not just the inline page', async () => {
    const ctx = createMockContext({ errors: queryDataset.errors });
    // Inline page: exactly the caller's limit (triggers spill), with a large total.
    mockQueryDataset.mockResolvedValue({
      rows: Array.from({ length: 5 }, (_, i) => ({ id: String(i) })),
      rowCount: 5,
      domain: 'data.seattle.gov',
      totalCount: 2183186,
      assembledQuery: '$limit=5',
    });
    // The staging request answers with more rows than the inline 5.
    mockFetchStagingRows.mockResolvedValue(
      Array.from({ length: 12 }, (_, i) => ({ id: String(i) })),
    );
    const registerTable = vi.fn().mockResolvedValue({ tableName: 'abcd_1234_rows', rowCount: 12 });
    setCanvas({
      acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas1234', isNew: true, registerTable }),
    } as unknown as DataCanvas);

    const input = queryDataset.input.parse({
      dataset_id: 'abcd-1234',
      where: 'year=2025',
      order: 'primary_type',
      limit: 5,
      offset: 20,
    });
    const result = await queryDataset.handler(input, ctx);

    // Canvas holds the staged set (12), not the 5-row inline page.
    expect(registerTable).toHaveBeenCalledTimes(1);
    const staged = registerTable.mock.calls[0]?.[1] as unknown[];
    expect(staged).toHaveLength(12);
    expect(result.canvas_row_count).toBe(12);
    // Inline rows stay bounded by the caller's limit.
    expect(result.rows).toHaveLength(5);
    // One staging request up to the safety cap, under the caller's clauses and offset, on the same ctx.
    expect(mockFetchStagingRows).toHaveBeenCalledTimes(1);
    expect(mockFetchStagingRows).toHaveBeenCalledWith(
      {
        domain: 'data.seattle.gov',
        datasetId: 'abcd-1234',
        where: 'year=2025',
        order: 'primary_type',
        offset: 20,
      },
      50_000,
      ctx,
    );
  });

  it('format renders every row — no render-only cap beyond the caller limit (#19)', () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({ id: String(i), type: 'X' }));
    const output = {
      rows,
      row_count: 60,
      assembled_query: '$limit=60',
      domain: 'data.seattle.gov',
      dataset_id: 'kzjm-xkqj',
    };
    const blocks = queryDataset.format!(output);
    const text = (blocks[0] as { text?: string }).text ?? '';
    // The 60th row is rendered and there is no "N more rows" summary marker.
    expect(text).toContain('| 59 | X |');
    expect(text).not.toMatch(/more rows/);
    const dataRows = text.split('\n').filter((l) => /^\| \d+ \| X \|$/.test(l));
    expect(dataRows).toHaveLength(60);
  });

  it('re-throws a service soql_error with the declared recovery hint attached', async () => {
    const ctx = createMockContext({ errors: queryDataset.errors });
    mockQueryDataset.mockRejectedValue(
      new McpError(
        JsonRpcErrorCode.ValidationError,
        'SoQL error: Query coordinator error: query.soql.no-such-column; No such column: no_such_column',
        { reason: 'soql_error', socrataCode: 'query.soql.no-such-column' },
      ),
    );

    const input = queryDataset.input.parse({
      dataset_id: 'ijzp-q8t2',
      where: 'no_such_column = 1',
    });
    await expect(queryDataset.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('No such column: no_such_column'),
      data: {
        reason: 'soql_error',
        socrataCode: 'query.soql.no-such-column',
        recovery: { hint: expect.stringContaining('socrata_get_dataset') },
      },
    });
  });

  describe('soql_error and not_tabular hints from the columns and parents the service read (#73, #74)', () => {
    /** The handler's rethrow of a service failure carrying `data`. */
    async function rethrown(
      data: Record<string, unknown>,
      message = 'SoQL error: x',
      datasetId = 'ijzp-q8t2',
    ) {
      mockQueryDataset.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ValidationError, message, data),
      );
      const ctx = createMockContext({ errors: queryDataset.errors });
      try {
        await queryDataset.handler(queryDataset.input.parse({ dataset_id: datasetId }), ctx);
      } catch (err) {
        if (err instanceof McpError) return err;
      }
      throw new Error('Expected the handler to throw an McpError.');
    }

    const hintOf = (err: McpError) => (err.data?.recovery as { hint?: string } | undefined)?.hint;

    it('names every referenced column with its type without assuming the first is wrong', async () => {
      const err = await rethrown({
        reason: 'soql_error',
        socrataCode: 'query.soql.type-mismatch',
        referenced_columns: [
          { field_name: 'district', type: 'text' },
          { field_name: 'id', type: 'number' },
          { field_name: 'date', type: 'floating_timestamp' },
        ],
      });

      expect(hintOf(err)).toBe(
        "The query names district (text), id (number), and date (floating_timestamp). Check each comparison or function argument. Text columns need single-quoted strings (year='2020'), and a quoted value matches only as stored; Number columns use bare literals (year=2020). Compare calendar_date or floating_timestamp columns with single-quoted ISO dates such as '2026-10-01'.",
      );
      expect(err.literals).toEqual(['district', 'id', 'date']);
    });

    it('describes ISO comparisons and system catalog names before the call', () => {
      for (const text of [queryDataset.description, queryDataset.input.shape.where.description]) {
        expect(text).toContain('calendar_date or floating_timestamp');
        expect(text).toContain("'2026-10-01'");
        expect(text).toContain('fixed_timestamp');
        expect(text).toContain("'2026-10-01T00:00:00Z'");
      }
      expect(queryDataset.input.shape.table_name.description).toContain('pg_tables');
      expect(queryDataset.output.shape.rows.description).toContain('booleans');
    });

    it('falls back to the column-free casts when the service read no columns', async () => {
      const err = await rethrown({ reason: 'soql_error', socrataCode: 'query.soql.type-mismatch' });

      expect(hintOf(err)).toMatch(
        /^An operator or function got a value of the wrong type\. Check data_type with socrata_get_dataset: Text columns/,
      );
      expect(err.literals).toEqual(['col::number', 'col::text', 'col::floating_timestamp']);
    });

    it('names the similar field names of an unknown column as literals', async () => {
      const err = await rethrown({
        reason: 'soql_error',
        socrataCode: 'query.soql.no-such-column',
        column: 'distrct',
        similar_columns: ['district'],
      });

      expect(hintOf(err)).toBe(
        `"distrct" is not a column. Similar field names: district. If it is a text value, single-quote it ('distrct').`,
      );
      expect(err.literals).toEqual(['district']);
    });

    it('gives an unknown function its own hint, never the field-name one', async () => {
      const err = await rethrown({
        reason: 'soql_error',
        socrataCode: 'query.soql.no-such-function',
      });

      const hint = hintOf(err);
      expect(hint).toContain('https://dev.socrata.com/docs/functions/');
      expect(hint).not.toContain('field_name');
    });

    it('names a refused story’s parents, keeping the 403’s status', async () => {
      const err = await rethrown(
        {
          reason: 'not_tabular',
          host: 'data.ny.gov',
          status: 403,
          dataset_id: '9hpx-asd8',
          asset_type: 'story',
          parent_dataset_ids: ['e52k-ymww'],
        },
        '9hpx-asd8 on data.ny.gov has no queryable rows: SODA refused row access, and the Discovery catalog lists its asset type as story.',
        '9hpx-asd8',
      );

      expect(err.data).toMatchObject({
        status: 403,
        recovery: {
          hint: '9hpx-asd8 is a story built on e52k-ymww; query that dataset_id on data.ny.gov, or call socrata_get_dataset with domain "data.ny.gov" and dataset_id "9hpx-asd8" for its portal page URL.',
        },
      });
      expect(err.literals).toBeUndefined();
    });
  });

  it('passes through optional SoQL clauses to service', async () => {
    const ctx = createMockContext({ errors: queryDataset.errors });
    mockQueryDataset.mockResolvedValue({
      rows: [],
      rowCount: 0,
      domain: 'data.seattle.gov',
      assembledQuery: '$select=category,count(*) $group=category $order=n DESC $limit=50',
    });

    const input = queryDataset.input.parse({
      dataset_id: 'abcd-1234',
      select: 'category, count(*) as n',
      group: 'category',
      order: 'n DESC',
      limit: 50,
    });
    await queryDataset.handler(input, ctx);

    const call = mockQueryDataset.mock.calls[0]![0];
    expect(call.select).toBe('category, count(*) as n');
    expect(call.group).toBe('category');
    expect(call.order).toBe('n DESC');
  });

  it('formats rows as markdown table when columns fit', () => {
    const output = {
      rows: [
        { incident_type: 'Theft', year: '2023' },
        { incident_type: 'Assault', year: '2023' },
      ],
      row_count: 2,
      assembled_query: '$where=year=2023',
      domain: 'data.seattle.gov',
      dataset_id: 'kzjm-xkqj',
    };
    const blocks = queryDataset.format!(output);
    expect(blocks.some((b) => b.type === 'text')).toBe(true);
    const text = (blocks[0] as { text?: string }).text ?? '';
    expect(text).toContain('kzjm-xkqj');
    expect(text).toContain('data.seattle.gov');
    expect(text).toContain('Theft');
  });

  it('formats empty result set without rows', () => {
    const output = {
      rows: [],
      row_count: 0,
      assembled_query: '$where=year=9999',
      domain: 'data.seattle.gov',
      dataset_id: 'kzjm-xkqj',
    };
    const blocks = queryDataset.format!(output);
    const text = (blocks[0] as { text?: string }).text ?? '';
    expect(text).toContain('No rows returned');
  });

  it('populates enrichment notice when query returns empty rows', async () => {
    const ctx = createMockContext({ errors: queryDataset.errors });
    mockQueryDataset.mockResolvedValue({
      rows: [],
      rowCount: 0,
      domain: 'data.seattle.gov',
      assembledQuery: '$where=year=9999 $limit=100',
    });

    const input = queryDataset.input.parse({ dataset_id: 'kzjm-xkqj', where: 'year=9999' });
    const result = await queryDataset.handler(input, ctx);

    expect(result.rows).toHaveLength(0);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toBeDefined();
    expect(enrichment.notice).toContain('No rows returned');
  });

  describe('spill discovery: table_name and the truncation notice (#30)', () => {
    /** Wire a fresh canvas whose registerTable resolves with the given table name and row count. */
    function spillCanvas(tableName: string, rowCount: number) {
      const registerTable = vi.fn().mockResolvedValue({ tableName, rowCount, columns: [] });
      setCanvas({
        acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas1234', isNew: true, registerTable }),
      } as unknown as DataCanvas);
      return registerTable;
    }

    /** A query result whose page fills `limit`. */
    function fullPage(limit: number, totalCount?: number) {
      mockQueryDataset.mockResolvedValue({
        rows: Array.from({ length: limit }, (_, i) => ({ id: String(i) })),
        rowCount: limit,
        domain: 'data.seattle.gov',
        ...(totalCount != null ? { totalCount } : {}),
        assembledQuery: `$limit=${limit}`,
        fieldTypes: new Map([['id', 'number']]),
      });
      mockFetchStagingRows.mockResolvedValue(
        Array.from({ length: 40 }, (_, i) => ({ id: String(i) })),
      );
    }

    it('returns the registered table name and names it plus both dataframe tools in the notice', async () => {
      const ctx = createMockContext({ errors: queryDataset.errors });
      fullPage(5, 2183186);
      spillCanvas('tazs_3rd5_rows', 40);

      const result = await queryDataset.handler(
        queryDataset.input.parse({ dataset_id: 'tazs-3rd5', limit: 5 }),
        ctx,
      );

      expect(result.table_name).toBe('tazs_3rd5_rows');
      expect(result.canvas_id).toBe('canvas1234');
      expect(result.canvas_offset).toBe(0);
      const enrichment = getEnrichment(ctx);
      expect(enrichment).toMatchObject({ truncated: true, shown: 5, cap: 5 });
      expect(enrichment.notice).toBe(
        `Rows filled the limit — more rows may match (exact count in total_count). Staged 40 rows as table "tazs_3rd5_rows" on canvas canvas1234: list its columns with socrata_dataframe_describe, then run SQL with socrata_dataframe_query. The staging limit is 50,000 rows; page with offset for rows beyond it. ${UNIQUE_ORDER_PAGING}`,
      );
      expect(String(enrichment.notice)).not.toContain('CANVAS_PROVIDER_TYPE');
    });

    it('drops the exact-count clause from the spilled notice when total_count is absent', async () => {
      const ctx = createMockContext({ errors: queryDataset.errors });
      fullPage(5);
      spillCanvas('tazs_3rd5_rows', 40);

      await queryDataset.handler(
        queryDataset.input.parse({ dataset_id: 'tazs-3rd5', limit: 5 }),
        ctx,
      );

      const notice = String(getEnrichment(ctx).notice);
      expect(notice).toMatch(/^Rows filled the limit — more rows may match\. Staged 40 rows/);
      expect(notice).not.toContain('total_count');
    });

    it('limit 1 on a large match returns one inline row with the staged copy', async () => {
      const ctx = createMockContext({ errors: queryDataset.errors });
      fullPage(1, 1137734);
      spillCanvas('tazs_3rd5_rows', 40);

      const result = await queryDataset.handler(
        queryDataset.input.parse({ dataset_id: 'tazs-3rd5', limit: 1 }),
        ctx,
      );

      expect(result.rows).toHaveLength(1);
      expect(result).toMatchObject({
        canvas_id: 'canvas1234',
        canvas_row_count: 40,
        table_name: 'tazs_3rd5_rows',
      });
    });

    it('with the canvas disabled: no table_name, no canvas_id, and the notice names neither dataframe tool', async () => {
      const ctx = createMockContext({ errors: queryDataset.errors });
      fullPage(5, 2183186);

      const result = await queryDataset.handler(
        queryDataset.input.parse({ dataset_id: 'tazs-3rd5', limit: 5 }),
        ctx,
      );

      expect(result.table_name).toBeUndefined();
      expect(result.canvas_id).toBeUndefined();
      expect(result.canvas_offset).toBeUndefined();
      const enrichment = getEnrichment(ctx);
      expect(enrichment).toMatchObject({ truncated: true, shown: 5, cap: 5 });
      expect(enrichment.notice).toBe(
        `Rows filled the limit — more rows may match (exact count in total_count). Page with offset or raise limit (max 5000). ${UNIQUE_ORDER_PAGING}`,
      );
      expect(String(enrichment.notice)).not.toMatch(/socrata_dataframe_|CANVAS_PROVIDER_TYPE/);
    });

    it('when the spill fails: no table_name, no canvas_id, and the notice says nothing was staged without naming a dataframe tool', async () => {
      const ctx = createMockContext({ errors: queryDataset.errors });
      fullPage(5);
      spillCanvas('tazs_3rd5_rows', 40).mockRejectedValue(new Error('DuckDB out of memory'));

      const result = await queryDataset.handler(
        queryDataset.input.parse({ dataset_id: 'tazs-3rd5', limit: 5 }),
        ctx,
      );

      expect(result.table_name).toBeUndefined();
      expect(result.canvas_id).toBeUndefined();
      expect(result.canvas_offset).toBeUndefined();
      expect(getEnrichment(ctx).notice).toBe(
        `Rows filled the limit — more rows may match. The matching rows were not staged on the canvas. Page with offset or raise limit (max 5000). ${UNIQUE_ORDER_PAGING}`,
      );
    });

    it('passes cancellation into registration and releases a newly minted canvas when aborted', async () => {
      fullPage(5);
      const controller = new AbortController();
      const ctx = createMockContext({ errors: queryDataset.errors, signal: controller.signal });
      const drop = vi.fn().mockResolvedValue(true);
      const registerTable = vi.fn((_name, _rows, { signal }) => {
        controller.abort();
        signal.throwIfAborted();
      });
      setCanvas({
        acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas1234', isNew: true, registerTable }),
        drop,
      } as unknown as DataCanvas);
      const input = queryDataset.input.parse({
        dataset_id: 'tazs-3rd5',
        limit: 5,
        stage_limit: 300000,
      });
      await expect(queryDataset.handler(input, ctx)).rejects.toMatchObject({ name: 'AbortError' });
      expect(registerTable.mock.calls[0]?.[2].signal).toBe(ctx.signal);
      expect(drop).toHaveBeenCalledWith('canvas1234', ctx);
    });

    it('when staging outlasts the deadline: the inline page stands and the notice names the faster query shapes (#51)', async () => {
      const ctx = createMockContext({ errors: queryDataset.errors });
      fullPage(5, 2183186);
      const registerTable = spillCanvas('tazs_3rd5_rows', 40);
      mockFetchStagingRows.mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.Timeout,
          'The request to data.seattle.gov did not complete.',
          {
            reason: 'retry_deadline_exceeded',
            host: 'data.seattle.gov',
          },
        ),
      );

      const result = await queryDataset.handler(
        queryDataset.input.parse({ dataset_id: 'tazs-3rd5', limit: 5 }),
        ctx,
      );

      expect(registerTable).not.toHaveBeenCalled();
      expect(result.rows).toHaveLength(5);
      expect(result.canvas_id).toBeUndefined();
      expect(result.canvas_offset).toBeUndefined();
      expect(result.table_name).toBeUndefined();
      expect(getEnrichment(ctx).notice).toBe(
        `Rows filled the limit — more rows may match (exact count in total_count). The matching rows were not staged on the canvas within the call's 50-second time limit; a narrower where, or no order, stages faster. Page with offset or raise limit (max 5000). ${UNIQUE_ORDER_PAGING}`,
      );
    });

    it.each([
      [
        'its reason',
        new McpError(JsonRpcErrorCode.RateLimited, 'Socrata rate limited the request.', {
          reason: 'rate_limited',
        }),
        'rate_limited',
      ],
      [
        'its error code when it carries no reason',
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Socrata API request failed: 503.'),
        'ServiceUnavailable',
      ],
    ])('when the staging request fails: the notice names %s (#51)', async (_l, failure, label) => {
      const ctx = createMockContext({ errors: queryDataset.errors });
      fullPage(5);
      spillCanvas('tazs_3rd5_rows', 40);
      mockFetchStagingRows.mockRejectedValue(failure);

      const result = await queryDataset.handler(
        queryDataset.input.parse({ dataset_id: 'tazs-3rd5', limit: 5 }),
        ctx,
      );

      expect(result.canvas_id).toBeUndefined();
      expect(result.canvas_offset).toBeUndefined();
      expect(getEnrichment(ctx).notice).toBe(
        `Rows filled the limit — more rows may match. The matching rows were not staged on the canvas (${label}). Page with offset or raise limit (max 5000). ${UNIQUE_ORDER_PAGING}`,
      );
    });

    it('a caller abort during staging fails the call as cancelled instead of returning the inline page (#51)', async () => {
      const controller = new AbortController();
      const cancellation = new DOMException('Caller cancelled the query', 'AbortError');
      const ctx = createMockContext({ errors: queryDataset.errors, signal: controller.signal });
      fullPage(5);
      spillCanvas('tazs_3rd5_rows', 40);
      mockFetchStagingRows.mockImplementation(() => {
        controller.abort(cancellation);
        return Promise.reject(cancellation);
      });

      await expect(
        queryDataset.handler(queryDataset.input.parse({ dataset_id: 'tazs-3rd5', limit: 5 }), ctx),
      ).rejects.toBe(cancellation);
    });

    it('a result under the limit carries no table_name and no truncation notice', async () => {
      const ctx = createMockContext({ errors: queryDataset.errors });
      mockQueryDataset.mockResolvedValue({
        rows: [{ id: '1' }],
        rowCount: 1,
        domain: 'data.seattle.gov',
        assembledQuery: '$limit=5',
      });
      const registerTable = spillCanvas('tazs_3rd5_rows', 1);

      const result = await queryDataset.handler(
        queryDataset.input.parse({ dataset_id: 'tazs-3rd5', limit: 5 }),
        ctx,
      );

      expect(registerTable).not.toHaveBeenCalled();
      expect(result.table_name).toBeUndefined();
      expect(getEnrichment(ctx).notice).toBeUndefined();
      expect(getEnrichment(ctx).truncated).toBeUndefined();
    });

    it('format names table_name, canvas_offset, and both dataframe tools on the canvas line', () => {
      const zeroLine =
        formatText({
          rows: [{ id: '1' }],
          row_count: 1,
          assembled_query: '$limit=1',
          domain: 'data.seattle.gov',
          dataset_id: 'tazs-3rd5',
          canvas_id: 'canvas1234',
          canvas_row_count: 40,
          canvas_offset: 0,
          table_name: 'tazs_3rd5_rows',
        })
          .split('\n')
          .find((l) => l.startsWith('**Canvas ID:**')) ?? '';

      expect(zeroLine).toContain('canvas1234');
      expect(zeroLine).toContain('`tazs_3rd5_rows`');
      expect(zeroLine).toContain('40 rows');
      expect(zeroLine).toContain('from offset 0;');
      expect(zeroLine).toContain('socrata_dataframe_describe');
      expect(zeroLine).toContain('socrata_dataframe_query');
      expect(zeroLine).toContain('using one unique order');
      expect(zeroLine).not.toContain('earlier rows excluded');

      const posLine =
        formatText({
          rows: [{ id: '1' }],
          row_count: 1,
          assembled_query: '$limit=1 $offset=1000',
          domain: 'data.seattle.gov',
          dataset_id: 'tazs-3rd5',
          canvas_id: 'canvas1234',
          canvas_row_count: 40,
          canvas_offset: 1000,
          table_name: 'tazs_3rd5_rows',
        })
          .split('\n')
          .find((l) => l.startsWith('**Canvas ID:**')) ?? '';

      expect(posLine).toContain('from offset 1000;');
      expect(posLine).toContain('earlier rows excluded');
      expect(posLine).toContain('rerun with offset 0 to stage from the start');
      expect(posLine).toContain('using one unique order');
    });

    it('tells callers in the description and the limit describe that a small limit still stages the copy', () => {
      expect(queryDataset.description).toContain(
        'When the server has a canvas and more rows match past a full page, up to stage_limit matching rows (default 50,000) starting at offset spill to a DataCanvas table whatever the limit: list its columns with socrata_dataframe_describe, then run SQL with socrata_dataframe_query. Pass stage false to return the page alone, without staging.',
      );
      expect(queryDataset.input.shape.limit.description).toContain(LIMIT_SPILL_DESC);
      expect(queryDataset.output.shape.table_name.description).toContain('socrata_dataframe_query');
    });

    it('describes the spill by behavior: no advertised text names a configuration variable', () => {
      const advertised = JSON.stringify([
        queryDataset.description,
        z.toJSONSchema(queryDataset.input, { io: 'input' }),
        z.toJSONSchema(queryDataset.output),
      ]);

      expect(advertised).not.toContain('CANVAS_PROVIDER_TYPE');
      // The spill needs more rows past the page, not only a full page.
      expect(advertised).not.toMatch(/fills? limit, up to 50,000/);
    });
  });

  describe('typed spill schema from the SODA field-type headers (#25)', () => {
    /** Spill `staged` rows with the given header field types; return the options registerTable saw. */
    async function spillWith(
      staged: Record<string, unknown>[],
      fieldTypes: Map<string, string> | undefined,
      ctx = createMockContext({ errors: queryDataset.errors }),
    ) {
      mockQueryDataset.mockResolvedValue({
        rows: staged.slice(0, 2),
        rowCount: 2,
        domain: 'data.cityofchicago.org',
        assembledQuery: '$limit=2',
        ...(fieldTypes ? { fieldTypes } : {}),
      });
      mockFetchStagingRows.mockResolvedValue(staged);
      const registerTable = vi
        .fn()
        .mockResolvedValue({ tableName: 'ijzp_q8t2_rows', rowCount: staged.length, columns: [] });
      setCanvas({
        acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas1234', isNew: true, registerTable }),
      } as unknown as DataCanvas);

      const result = await queryDataset.handler(
        queryDataset.input.parse({ dataset_id: 'ijzp-q8t2', limit: 2 }),
        ctx,
      );
      return { result, registerTable, options: registerTable.mock.calls[0]?.[2] };
    }

    it('registers SODA number columns and number-typed aggregate aliases as DOUBLE, others as inferred', async () => {
      const staged = [
        {
          id: '1',
          primary_type: 'HOMICIDE',
          year: '2025',
          date: '2025-01-02T03:04:05.000',
          arrest: true,
          n: '7',
        },
        {
          id: '2',
          primary_type: 'HOMICIDE',
          year: '2025',
          date: '2025-01-03T00:00:00.000',
          arrest: false,
          n: '3',
        },
      ];
      const { options, registerTable } = await spillWith(
        staged,
        new Map([
          ['id', 'number'],
          ['primary_type', 'text'],
          ['year', 'number'],
          ['date', 'floating_timestamp'],
          ['arrest', 'boolean'],
          ['n', 'number'],
        ]),
      );

      expect(options?.schema).toEqual([
        { name: 'id', type: 'DOUBLE', nullable: true },
        { name: 'primary_type', type: 'VARCHAR', nullable: true },
        { name: 'year', type: 'DOUBLE', nullable: true },
        { name: 'date', type: 'VARCHAR', nullable: true },
        { name: 'arrest', type: 'BOOLEAN', nullable: true },
        { name: 'n', type: 'DOUBLE', nullable: true },
      ]);
      // Row payload is untouched: SODA strings go to the canvas as-is.
      expect(registerTable.mock.calls[0]?.[1]).toEqual(staged);
    });

    it('adds a header field absent from every staged row, and skips `:`-prefixed system fields', async () => {
      const { options } = await spillWith(
        [{ id: '1' }, { id: '2' }],
        new Map([
          ['id', 'number'],
          ['latitude', 'number'],
          [':@computed_region_awaf_s7ux', 'number'],
        ]),
      );

      expect(options?.schema).toEqual([
        { name: 'id', type: 'DOUBLE', nullable: true },
        { name: 'latitude', type: 'DOUBLE', nullable: true },
      ]);
    });

    it('infers columns over every staged row, not a 100-row sniff', async () => {
      const staged = Array.from({ length: 150 }, (_, i) => ({
        id: String(i),
        ...(i === 140 ? { latitude: '41.8' } : {}),
      }));
      const { options } = await spillWith(staged, new Map([['id', 'number']]));

      expect(options?.schema?.map((c: { name: string }) => c.name)).toEqual(['id', 'latitude']);
    });

    it('falls back to inferred types with a warning when the headers are missing', async () => {
      const ctx = createMockContext({ errors: queryDataset.errors });
      const { result, options } = await spillWith(
        [
          { id: '1', year: '2025' },
          { id: '2', year: '2024' },
        ],
        undefined,
        ctx,
      );

      expect(options?.schema).toEqual([
        { name: 'id', type: 'VARCHAR', nullable: true },
        { name: 'year', type: 'VARCHAR', nullable: true },
      ]);
      expect(result.canvas_id).toBe('canvas1234');
      const log = ctx.log as MockContextLogger;
      expect(log.calls.some((c) => c.level === 'warning' && /X-SODA2/.test(c.msg))).toBe(true);
    });
  });

  it('format shows canvas_id when spilled to canvas', () => {
    const output = {
      rows: [],
      row_count: 0,
      assembled_query: '$limit=100',
      domain: 'data.seattle.gov',
      dataset_id: 'kzjm-xkqj',
      canvas_id: 'abc1234567',
    };
    const blocks = queryDataset.format!(output);
    const text = (blocks[0] as { text?: string }).text ?? '';
    expect(text).toContain('abc1234567');
  });
});

const CHICAGO = { domain: 'data.cityofchicago.org', dataset_id: 'ijzp-q8t2' };

/** The error envelope of a contract result that failed. */
function errorOf(result: Awaited<ReturnType<typeof runToolContract>>) {
  expect(result.isError).toBe(true);
  return (
    result.structuredContent as {
      error: { code: number; message: string; data: Record<string, unknown> };
    }
  ).error;
}

describe('a limit above the 5,000-row per-call cap (#55)', () => {
  /** A page of `served` rows, with the service's recount when it produced one. */
  function servedPage(served: number, totalCount?: number) {
    mockQueryDataset.mockResolvedValue({
      rows: Array.from({ length: served }, (_, i) => ({ id: String(i) })),
      rowCount: served,
      domain: 'data.cityofchicago.org',
      ...(totalCount != null ? { totalCount } : {}),
      assembledQuery: `$limit=${served}`,
      fieldTypes: new Map([['id', 'number']]),
    });
  }

  /** The advertised JSON Schema of a tool copy's `limit` input. */
  function limitSchema(def: typeof queryDataset) {
    const { properties } = z.toJSONSchema(def.input, { io: 'input' });
    return properties?.limit as { maximum?: number; description?: string };
  }

  it('serves limit 8000 as 5000 and names the requested limit, the served limit, and the offset that continues', async () => {
    servedPage(5000, 238_183);

    const result = await runToolContract(queryDataset, { ...CHICAGO, limit: 8000 });

    expect(mockQueryDataset).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 5000, offset: 0 }),
      expect.anything(),
    );
    const notice = `The requested limit 8000 was served as 5000: the per-call cap is 5000, and more rows may match (exact count in total_count). Continue with offset 5000. ${UNIQUE_ORDER_PAGING}`;
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.rows).toHaveLength(5000);
    expect(sc).toMatchObject({
      total_count: 238_183,
      truncated: true,
      shown: 5000,
      cap: 5000,
      notice,
    });
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it('continues from the caller offset and claims no exact count when the recount failed', async () => {
    servedPage(5000);

    const result = await runToolContract(queryDataset, {
      ...CHICAGO,
      limit: 50_000,
      offset: 20_000,
    });

    expect((result.structuredContent as Record<string, unknown>).notice).toBe(
      `The requested limit 50000 was served as 5000: the per-call cap is 5000, and more rows may match. Continue with offset 25000. ${UNIQUE_ORDER_PAGING}`,
    );
  });

  it('stages the match when the served page is full and more rows match', async () => {
    servedPage(5000, 238_183);
    mockFetchStagingRows.mockResolvedValue(
      Array.from({ length: 12 }, (_, i) => ({ id: String(i) })),
    );
    const registerTable = vi
      .fn()
      .mockResolvedValue({ tableName: 'ijzp_q8t2_rows', rowCount: 12, columns: [] });
    setCanvas({
      acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas1234', isNew: true, registerTable }),
    } as unknown as DataCanvas);

    const result = await runToolContract(queryDataset, { ...CHICAGO, limit: 8000 });

    expect(registerTable).toHaveBeenCalledTimes(1);
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc).toMatchObject({
      canvas_id: 'canvas1234',
      canvas_row_count: 12,
      canvas_offset: 0,
      table_name: 'ijzp_q8t2_rows',
    });
    expect(sc.notice).toBe(
      `The requested limit 8000 was served as 5000: the per-call cap is 5000, and more rows may match (exact count in total_count). Continue with offset 5000. Staged 12 rows as table "ijzp_q8t2_rows" on canvas canvas1234: list its columns with socrata_dataframe_describe, then run SQL with socrata_dataframe_query. The staging limit is 50,000 rows; page with offset for rows beyond it. ${UNIQUE_ORDER_PAGING}`,
    );
  });

  it.each([
    ['the match ends inside the served page', 3000, undefined],
    ['the count equals the served page', 5000, 5000],
  ])(
    'adds no notice and stages nothing when %s: the cut held no rows back',
    async (_l, served, totalCount) => {
      servedPage(served, totalCount);
      const registerTable = vi.fn();
      setCanvas({
        acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas1234', isNew: true, registerTable }),
      } as unknown as DataCanvas);

      const result = await runToolContract(queryDataset, { ...CHICAGO, limit: 8000 });

      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc.rows).toHaveLength(served);
      for (const key of ['notice', 'truncated', 'canvas_id', 'canvas_offset']) {
        expect(sc).not.toHaveProperty(key);
      }
      expect(registerTable).not.toHaveBeenCalled();
    },
  );

  it('drops the raise-limit advice at the cap, where a larger limit serves no more rows', async () => {
    servedPage(5000, 238_183);

    const result = await runToolContract(queryDataset, { ...CHICAGO, limit: 5000 });

    expect((result.structuredContent as Record<string, unknown>).notice).toBe(
      `Rows filled the limit — more rows may match (exact count in total_count). Page with offset. ${UNIQUE_ORDER_PAGING}`,
    );
  });

  it('keeps the raise-limit advice below the cap', async () => {
    servedPage(4999, 238_183);

    const result = await runToolContract(queryDataset, { ...CHICAGO, limit: 4999 });

    expect((result.structuredContent as Record<string, unknown>).notice).toBe(
      `Rows filled the limit — more rows may match (exact count in total_count). Page with offset or raise limit (max 5000). ${UNIQUE_ORDER_PAGING}`,
    );
  });

  it('with the switch on, advertises the 50,000 ceiling and the 5,000-row cut', () => {
    expect(limitSchema(queryDataset)).toMatchObject({
      maximum: 50_000,
      description: `Max rows to return (1–50,000). One call returns at most 5,000 rows: a larger limit is served as 5,000, with a notice naming the offset that continues when more rows match. Default 100. ${LIMIT_PAGING_DESC} ${LIMIT_SPILL_DESC}`,
    });
  });

  it('with the switch off, keeps 5,000 as the schema maximum and rejects limit 8000 as invalid arguments', async () => {
    serverConfig.clampLimits = false;

    expect(limitSchema(queryDataset)).toMatchObject({
      maximum: 5000,
      description: `Max rows to return (1–5000). Default 100. ${LIMIT_PAGING_DESC} ${LIMIT_SPILL_DESC}`,
    });
    const error = errorOf(await runToolContract(queryDataset, { ...CHICAGO, limit: 8000 }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(mockQueryDataset).not.toHaveBeenCalled();
  });
});

describe('table_name names the staged table (#58)', () => {
  /** A one-row page of a 441-row match, with the rows to stage. */
  function largeMatch() {
    mockQueryDataset.mockResolvedValue({
      rows: [{ id: '1' }],
      rowCount: 1,
      domain: 'data.cityofchicago.org',
      totalCount: 441,
      assembledQuery: "$where=primary_type='HOMICIDE' AND year=2025 $limit=1",
      fieldTypes: new Map([['id', 'number']]),
    });
    mockFetchStagingRows.mockResolvedValue(
      Array.from({ length: 441 }, (_, i) => ({ id: String(i) })),
    );
  }

  /**
   * Wire a canvas that registers what it is given. `existing` is the table the
   * canvas reports under the name being written, when it already holds one.
   */
  function wireCanvas(isNew: boolean, existing?: { name: string; rowCount: number }) {
    const registerTable = vi.fn((tableName: string, rows: unknown[]) =>
      Promise.resolve({ tableName, rowCount: rows.length, columns: [] }),
    );
    const describeTables = vi
      .fn()
      .mockResolvedValue(existing ? [{ ...existing, kind: 'table', columns: [] }] : []);
    setCanvas({
      acquire: vi.fn().mockResolvedValue({
        canvasId: 'canvas1234',
        isNew,
        registerTable,
        describe: describeTables,
      }),
    } as unknown as DataCanvas);
    return { registerTable, describeTables };
  }

  it('stages under the caller name, lowercased, and returns that name on both surfaces', async () => {
    largeMatch();
    const { registerTable } = wireCanvas(true);

    const result = await runToolContract(queryDataset, {
      ...CHICAGO,
      where: "primary_type='HOMICIDE' AND year=2025",
      limit: 1,
      table_name: 'H2025',
    });

    expect(registerTable.mock.calls[0]?.[0]).toBe('h2025');
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc).toMatchObject({ table_name: 'h2025', canvas_row_count: 441 });
    expect(String(sc.notice)).toContain('Staged 441 rows as table "h2025" on canvas canvas1234');
    expect(contentText(result)).toContain('441 rows staged as table `h2025`');
  });

  it.each([
    ['omitted', {}, 'data.cityofchicago.org', 'ijzp-q8t2', 'ijzp_q8t2_rows'],
    ['empty', { table_name: '' }, 'data.cityofchicago.org', 'ijzp-q8t2', 'ijzp_q8t2_rows'],
    ['empty', { table_name: '' }, 'data.cityofnewyork.us', '43nn-pn8j', 't_43nn_pn8j_rows'],
  ])(
    'stages under the derived name when table_name is %s (%s → %s)',
    async (_l, extra, domain, datasetId, derived) => {
      largeMatch();
      const { registerTable } = wireCanvas(true);

      const result = await runToolContract(queryDataset, {
        domain,
        dataset_id: datasetId,
        limit: 1,
        ...extra,
      });

      expect(result.isError).toBeFalsy();
      expect(registerTable.mock.calls[0]?.[0]).toBe(derived);
      expect((result.structuredContent as Record<string, unknown>).table_name).toBe(derived);
    },
  );

  it.each([
    ['a leading digit', '2025'],
    ['a hyphen', 'a-b'],
    ['a space', 'h 2025'],
    ['64 characters', `t${'x'.repeat(63)}`],
  ])(
    'rejects a name with %s before any upstream request, naming the accepted pattern',
    async (_l, name) => {
      largeMatch();

      const error = errorOf(await runToolContract(queryDataset, { ...CHICAGO, table_name: name }));

      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.message).toContain('^[a-z_][a-z0-9_]{0,62}$');
      expect(mockQueryDataset).not.toHaveBeenCalled();
    },
  );

  it.each(['select', 'SELECT', 'Order'])(
    'rejects %s, a SQL keyword the canvas refuses as a table name, before any upstream request',
    async (name) => {
      largeMatch();

      const error = errorOf(await runToolContract(queryDataset, { ...CHICAGO, table_name: name }));

      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.message).toContain(`"${name.toLowerCase()}" is a SQL keyword`);
      expect(mockQueryDataset).not.toHaveBeenCalled();
    },
  );

  it('advertises a pattern the raw mixed-case name passes, with no regex flag', () => {
    const schema = z.toJSONSchema(queryDataset.input, { io: 'input' }).properties?.table_name as {
      type?: string;
      pattern?: string;
    };

    expect(schema).toMatchObject({ type: 'string', pattern: '^[A-Za-z_][A-Za-z0-9_]{0,62}$' });
    expect(new RegExp(schema.pattern ?? '').test('H2025')).toBe(true);
    expect(new RegExp(schema.pattern ?? '').test('2025')).toBe(false);
  });

  it('names the replaced table and its previous row count when the canvas already holds one by that name', async () => {
    largeMatch();
    const { describeTables } = wireCanvas(false, { name: 'ijzp_q8t2_rows', rowCount: 353 });

    const result = await runToolContract(queryDataset, {
      ...CHICAGO,
      limit: 1,
      canvas_id: 'canvas1234',
    });

    // The lookup carries the call's signal, so a cancelled call stops it.
    expect(describeTables).toHaveBeenCalledWith({
      tableName: 'ijzp_q8t2_rows',
      signal: expect.any(AbortSignal),
    });
    const notice = `Rows filled the limit — more rows may match (exact count in total_count). Staged 441 rows as table "ijzp_q8t2_rows" on canvas canvas1234: list its columns with socrata_dataframe_describe, then run SQL with socrata_dataframe_query. Replaced table "ijzp_q8t2_rows" (previously 353 rows). The staging limit is 50,000 rows; page with offset for rows beyond it. ${UNIQUE_ORDER_PAGING}`;
    expect((result.structuredContent as Record<string, unknown>).notice).toBe(notice);
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it.each([
    ['a canvas this call minted', true],
    ['a canvas without a table of that name', false],
  ])('adds no replacement sentence on %s', async (_l, isNew) => {
    largeMatch();
    const { describeTables, registerTable } = wireCanvas(isNew);

    const result = await runToolContract(queryDataset, {
      ...CHICAGO,
      limit: 1,
      table_name: 'h2026',
    });

    expect(registerTable).toHaveBeenCalledTimes(1);
    expect(describeTables).toHaveBeenCalledTimes(isNew ? 0 : 1);
    expect(String((result.structuredContent as Record<string, unknown>).notice)).not.toContain(
      'Replaced',
    );
  });

  /** A page holding the whole match from offset: `rowCount` rows under a limit of 100, no count. */
  function wholeMatch(rowCount: number) {
    mockQueryDataset.mockResolvedValue({
      rows: Array.from({ length: rowCount }, (_, i) => ({ id: String(i) })),
      rowCount,
      domain: 'data.cityofchicago.org',
      assembledQuery: "$where=primary_type='HOMICIDE' AND year=2026 $limit=100",
    });
  }

  it.each([
    [
      3,
      'Nothing was staged as table "h2026": no rows match past this page, and only a match that runs past the page is staged. Rerun with a limit below 3 to stage these rows.',
    ],
    [
      1,
      'Nothing was staged as table "h2026": no rows match past this page, and only a match that runs past the page is staged.',
    ],
  ])(
    'says why a named table was not staged when the %i-row match fits the page',
    async (rowCount, notice) => {
      wholeMatch(rowCount);
      const { registerTable } = wireCanvas(true);

      const result = await runToolContract(queryDataset, {
        ...CHICAGO,
        where: "primary_type='HOMICIDE' AND year=2026",
        table_name: 'H2026',
      });

      expect(registerTable).not.toHaveBeenCalled();
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc).not.toHaveProperty('canvas_id');
      expect(sc).not.toHaveProperty('truncated');
      expect(sc.notice).toBe(notice);
      expect(contentText(result)).toContain(`> ${notice}`);
    },
  );

  it('adds no notice when the match fits the page and no table was named', async () => {
    wholeMatch(3);
    wireCanvas(true);

    const result = await runToolContract(queryDataset, CHICAGO);

    expect(result.structuredContent as Record<string, unknown>).not.toHaveProperty('notice');
  });

  it.each([
    [
      'when the match fits the page',
      () => wholeMatch(3),
      100,
      'Nothing was staged as table "h2026": this server has no DataCanvas.',
    ],
    [
      'beside the paging guidance when more rows match',
      largeMatch,
      1,
      `Rows filled the limit — more rows may match (exact count in total_count). Nothing was staged as table "h2026": this server has no DataCanvas. Page with offset or raise limit (max 5000). ${UNIQUE_ORDER_PAGING}`,
    ],
  ])(
    'says a named table was not staged on a server without a canvas, %s',
    async (_l, serve, limit, notice) => {
      serve();

      const result = await runToolContract(queryDataset, {
        ...CHICAGO,
        limit,
        table_name: 'h2026',
      });

      expect(mockFetchStagingRows).not.toHaveBeenCalled();
      expect((result.structuredContent as Record<string, unknown>).notice).toBe(notice);
    },
  );

  describe('blank optional fields and table_name under mcp-ts-core blank_as_absent (#86)', () => {
    it.each([
      ['mixed-case', 'My_Table', 'my_table'],
      ['leading underscore with digit', '_a1', '_a1'],
      ['63 characters', 'A'.repeat(63), 'a'.repeat(63)],
      ['surrounding whitespace repaired by padded_string', ' H2025 ', 'h2025'],
    ])(
      'normalizes a valid %s table_name (%s → %s) and stages under it on both surfaces',
      async (_label, rawName, expectedName) => {
        largeMatch();
        const { registerTable } = wireCanvas(true);

        const result = await runToolContract(queryDataset, {
          ...CHICAGO,
          limit: 1,
          table_name: rawName,
        });

        expect(result.isError).toBeFalsy();
        expect(registerTable.mock.calls[0]?.[0]).toBe(expectedName);
        expect(result.structuredContent).toMatchObject({ table_name: expectedName });
        expect(contentText(result)).toContain(`staged as table \`${expectedName}\``);
      },
    );

    it('lets direct input.safeParse reject blank table_name so blank_as_absent owns wire handling', () => {
      expect(queryDataset.input.safeParse({ ...CHICAGO, table_name: '' }).success).toBe(false);
    });

    it('treats blank canvas_id as omitted under default blank_as_absent on both surfaces', async () => {
      largeMatch();
      const { registerTable } = wireCanvas(true);

      const result = await runToolContract(queryDataset, {
        ...CHICAGO,
        limit: 1,
        canvas_id: '',
      });

      expect(result.isError).toBeFalsy();
      expect(mockQueryDataset).toHaveBeenCalledTimes(1);
      expect(registerTable).toHaveBeenCalledTimes(1);
      expect(result.structuredContent).toMatchObject({
        canvas_id: 'canvas1234',
        table_name: 'ijzp_q8t2_rows',
      });
      const text = contentText(result);
      expect(text).toContain('canvas1234');
      expect(text).toContain('ijzp_q8t2_rows');
    });

    it('accepts combined blank canvas_id, table_name, and where under default blank_as_absent', async () => {
      largeMatch();
      const { registerTable } = wireCanvas(true);

      const result = await runToolContract(queryDataset, {
        ...CHICAGO,
        limit: 1,
        canvas_id: '',
        table_name: '',
        where: '',
      });

      expect(result.isError).toBeFalsy();
      expect(mockQueryDataset).toHaveBeenCalledTimes(1);
      expect(registerTable.mock.calls[0]?.[0]).toBe('ijzp_q8t2_rows');
      expect(result.structuredContent).toMatchObject({
        canvas_id: 'canvas1234',
        table_name: 'ijzp_q8t2_rows',
      });
      const text = contentText(result);
      expect(text).toContain('canvas1234');
      expect(text).toContain('ijzp_q8t2_rows');
    });

    it.each([
      ['canvas_id', { canvas_id: '' }],
      ['table_name', { table_name: '' }],
    ])('rejects blank %s with -32602 when blankAsUnset is false', async (field, extra) => {
      largeMatch();

      const result = await runToolContract(
        queryDataset,
        { ...CHICAGO, ...extra },
        { input: { blankAsUnset: false } },
      );

      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data).toMatchObject({ reason: 'invalid_arguments' });
      expect(error.message).toContain(field);
      expect(contentText(result)).toContain('invalid_arguments');
      expect(mockQueryDataset).not.toHaveBeenCalled();
    });

    it.each([
      ['whitespace canvas_id', { ...CHICAGO, canvas_id: '   ' }],
      ['malformed canvas_id', { ...CHICAGO, canvas_id: 'bad' }],
      ['whitespace table_name', { ...CHICAGO, table_name: '   ' }],
      ['blank required dataset_id', { domain: CHICAGO.domain, dataset_id: '' }],
      ['whitespace required dataset_id', { domain: CHICAGO.domain, dataset_id: '   ' }],
    ])('rejects %s with -32602 before any upstream request', async (_label, args) => {
      largeMatch();

      const result = await runToolContract(queryDataset, args);

      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data).toMatchObject({ reason: 'invalid_arguments' });
      expect(contentText(result)).toContain('invalid_arguments');
      expect(mockQueryDataset).not.toHaveBeenCalled();
    });

    it('retains pattern constraints on canvas_id and table_name in tools/list JSON Schema', () => {
      const properties = z.toJSONSchema(queryDataset.input, { io: 'input' }).properties as Record<
        string,
        { type?: string; pattern?: string }
      >;

      expect(properties.canvas_id).toMatchObject({
        type: 'string',
        pattern: '^[A-Za-z0-9_-]{10}$',
      });
      expect(properties.table_name).toMatchObject({
        type: 'string',
        pattern: '^[A-Za-z_][A-Za-z0-9_]{0,62}$',
      });
    });
  });
});

describe('format() table columns are the union of every row’s keys (#49)', () => {
  /** The #49 repro’s shape: SODA omits a null `grade`, so rows 0–8 carry none and 9–19 carry A. */
  const REPRO_ROWS = Array.from({ length: 20 }, (_, i) => ({
    camis: i < 10 ? '30191841' : '30075445',
    dba: i < 10 ? 'DJ REYNOLDS PUB' : 'MORRIS PARK BAKE SHOP',
    ...(i >= 9 ? { grade: 'A' } : {}),
    score: String(i),
  }));

  const output = (rows: Record<string, unknown>[]) => ({
    rows,
    row_count: rows.length,
    assembled_query: '$limit=20',
    domain: 'data.cityofnewyork.us',
    dataset_id: '43nn-pn8j',
  });

  it('renders a grade column the first row lacks, with A in the 11 rows that carry it', () => {
    const lines = formatText(output(REPRO_ROWS)).split('\n');

    expect(lines).toContain('| camis | dba | score | grade |');
    expect(lines).toContain('| 30191841 | DJ REYNOLDS PUB | 0 |  |');
    expect(lines).toContain('| 30075445 | MORRIS PARK BAKE SHOP | 19 | A |');
    expect(lines.filter((l) => l.endsWith(' | A |'))).toHaveLength(11);
    expect(lines.filter((l) => l.endsWith(' |  |'))).toHaveLength(9);
  });

  it('adds a column for a key absent from every earlier row, so no value is missing from the table', () => {
    const rows = [{ a: '1' }, { a: '2', b: 'x' }, { c: 'y', a: '3' }];
    const lines = formatText(output(rows)).split('\n');

    expect(lines.slice(lines.indexOf('| a | b | c |'))).toEqual([
      '| a | b | c |',
      '| :--- | :--- | :--- |',
      '| 1 |  |  |',
      '| 2 | x |  |',
      '| 3 |  | y |',
    ]);
  });

  it('falls back to fenced JSON when the union passes 10 columns though the first row has 10', () => {
    const ten = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, String(i)]));
    const text = formatText(output([ten, { ...ten, k10: '10' }]));

    expect(text).not.toContain('| k0 |');
    expect(text).toContain(`\`\`\`json\n${JSON.stringify({ ...ten, k10: '10' })}\n\`\`\``);
  });

  it('keeps a line break in a value or a column key as a numeric reference, the row on one line (#71)', () => {
    const lines = formatText(output([{ 'two\r\nlines': 'a', note: 'l1\nl2' }])).split('\n');
    const header = lines.indexOf('| two&#13;&#10;lines | note |');

    expect(header).toBeGreaterThan(-1);
    expect(lines.slice(header)).toEqual([
      '| two&#13;&#10;lines | note |',
      '| :--- | :--- |',
      '| a | l1&#10;l2 |',
    ]);
  });

  it('renders rows whose keys all match exactly as before', () => {
    const text = formatText(
      output([
        { incident_type: 'Theft', year: '2023' },
        { incident_type: 'Assault', year: '2023' },
      ]),
    );

    expect(text.slice(text.indexOf('| incident_type'))).toBe(
      '| incident_type | year |\n| :--- | :--- |\n| Theft | 2023 |\n| Assault | 2023 |',
    );
  });
});

describe('the **Query:** echo reads back as the assembled query (#60)', () => {
  const output = (assembled_query: string) => ({
    rows: [{ id: '1' }],
    row_count: 1,
    assembled_query,
    domain: 'data.cityofnewyork.us',
    dataset_id: '43nn-pn8j',
  });

  it('renders text that parses as emphasis inside a code span, read back verbatim', () => {
    const text = formatText(output("$where=dba='*none*' $limit=100"));

    expect(text).toContain("\n**Query:** `$where=dba='*none*' $limit=100`\n");
    expect(readCodeEcho(text, 'Query')).toBe("$where=dba='*none*' $limit=100");
  });

  it('renders a query without Markdown punctuation as the same text inside a code span', () => {
    expect(formatText(output('$where=year=2023 $limit=100'))).toContain(
      '\n**Query:** `$where=year=2023 $limit=100`\n',
    );
  });

  it('fences a query whose where clause holds a line break, read back verbatim', () => {
    const query = "$where=boro='Manhattan'\n- AND grade='A' $limit=100";
    const text = formatText(output(query));

    expect(text).toContain(`\n**Query:**\n\`\`\`\n${query}\n\`\`\`\n`);
    expect(readCodeEcho(text, 'Query')).toBe(query);
  });

  it('sizes the span past a backtick in caller text', () => {
    const text = formatText(output("$where=dba='a`b' $limit=100"));

    expect(readCodeEcho(text, 'Query')).toBe("$where=dba='a`b' $limit=100");
  });

  it('keeps structuredContent.assembled_query byte-identical to the service echo', async () => {
    const assembled = "$where=dba='*none*' $limit=100";
    mockQueryDataset.mockResolvedValue({
      rows: [],
      rowCount: 0,
      domain: 'data.cityofnewyork.us',
      assembledQuery: assembled,
    });

    const result = await runToolContract(queryDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: '43nn-pn8j',
      where: "dba='*none*'",
    });

    expect((result.structuredContent as Record<string, unknown>).assembled_query).toBe(assembled);
    expect(readCodeEcho(contentText(result), 'Query')).toBe(assembled);
  });
});

describe('canvas_renamed_columns formatting, parity, and #80/#83 spill behavior', () => {
  const baseOutput = {
    rows: [{ id: '1' }],
    row_count: 1,
    assembled_query: '$limit=1',
    domain: 'data.cdc.gov',
    dataset_id: 'bbhn-4mdn',
    canvas_id: 'canvas1234',
    canvas_row_count: 10,
    canvas_offset: 0,
    table_name: 'bbhn_4mdn_rows',
  };

  it('renders canvas_renamed_columns in format() with safe CommonMark escaping for Markdown-hostile field names', () => {
    const markdownIt = new MarkdownIt();
    const renamed = [
      { field_name: 'group', canvas_name: 'group_' },
      { field_name: ':id', canvas_name: '_id' },
      { field_name: '*bold*', canvas_name: '_bold_' },
      { field_name: 'a`b', canvas_name: 'a_b' },
      { field_name: '', canvas_name: 'col' },
      { field_name: 'two\nlines', canvas_name: 'two_lines' },
    ];
    const parsed = queryDataset.output.parse({ ...baseOutput, canvas_renamed_columns: renamed });
    const text = formatText(parsed);

    const line = text.split('\n').find((l) => l.startsWith('**Renamed canvas columns:**')) ?? '';
    expect(line).toContain('`group` → `group_`');
    expect(line).toContain('`:id` → `_id`');
    expect(line).toContain('`*bold*` → `_bold_`');
    expect(line).toContain('``a`b`` → `a_b`');
    expect(line).toContain('"" → `col`');
    expect(line).toContain('two&#10;lines → `two_lines`');
    // Line stays on one line — no unescaped newline breakout.
    const html = markdownIt.render(line);
    expect(html).not.toContain('<em>bold</em>');
    expect(html).toContain('<code>a`b</code>');
  });

  it('omits Renamed canvas columns line when canvas_renamed_columns is absent', () => {
    const text = formatText(baseOutput);
    expect(text).not.toContain('**Renamed canvas columns:**');
  });

  it('skips fetchViewsFieldTypes on header-bearing spills and projected/grouped headerless spills (#80)', async () => {
    const registerTable = vi
      .fn()
      .mockResolvedValue({ tableName: 'fdpt_nzk4_rows', rowCount: 3, columns: [] });
    setCanvas({
      acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas1234', isNew: true, registerTable }),
    } as unknown as DataCanvas);
    mockFetchStagingRows.mockResolvedValue([
      { id: '1', val: '10' },
      { id: '2', val: '20' },
      { id: '3', val: '30' },
    ]);

    // 1. Header-bearing spill -> 0 views calls.
    mockQueryDataset.mockResolvedValue({
      rows: [{ id: '1', val: '10' }],
      rowCount: 1,
      domain: 'data.cityofnewyork.us',
      assembledQuery: '$limit=1',
      fieldTypes: new Map([
        ['id', 'number'],
        ['val', 'number'],
      ]),
    });
    await runToolContract(queryDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: 'fdpt-nzk4',
      limit: 1,
    });
    expect(mockFetchViewsFieldTypes).not.toHaveBeenCalled();

    // 2. Headerless projection -> 0 views calls + TRY_CAST disclosure.
    mockQueryDataset.mockResolvedValue({
      rows: [{ id: '1', val: '10' }],
      rowCount: 1,
      domain: 'data.cityofnewyork.us',
      assembledQuery: "$select=*, 'text' as x $limit=1",
    });
    const projected = await runToolContract(queryDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: 'fdpt-nzk4',
      select: "*, 'text' as x",
      limit: 1,
    });
    expect(mockFetchViewsFieldTypes).not.toHaveBeenCalled();
    expect(String((projected.structuredContent as Record<string, unknown>).notice)).toContain(
      'TRY_CAST(col AS DOUBLE)',
    );
    expect(contentText(projected)).toContain('TRY_CAST(col AS DOUBLE)');

    // 3. Headerless unprojected spill -> 1 views call; resolved types suppress TRY_CAST warning.
    mockFetchViewsFieldTypes.mockResolvedValueOnce(
      new Map([
        ['id', 'number'],
        ['val', 'number'],
      ]),
    );
    const unprojected = await runToolContract(queryDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: 'fdpt-nzk4',
      limit: 1,
    });
    expect(mockFetchViewsFieldTypes).toHaveBeenCalledTimes(1);
    expect(String((unprojected.structuredContent as Record<string, unknown>).notice)).not.toContain(
      'TRY_CAST',
    );
  });

  it('propagates caller abort during fetchViewsFieldTypes instead of returning the inline page (#80)', async () => {
    const controller = new AbortController();
    const cancellation = new DOMException('Cancelled during views lookup', 'AbortError');
    mockQueryDataset.mockResolvedValue({
      rows: [{ id: '1' }],
      rowCount: 1,
      domain: 'data.cityofnewyork.us',
      assembledQuery: '$limit=1',
    });
    mockFetchStagingRows.mockResolvedValue([{ id: '1' }, { id: '2' }]);
    mockFetchViewsFieldTypes.mockImplementation(() => {
      controller.abort(cancellation);
      return Promise.reject(cancellation);
    });
    setCanvas({
      acquire: vi.fn(),
    } as unknown as DataCanvas);

    await expect(
      queryDataset.handler(
        queryDataset.input.parse({
          domain: 'data.cityofnewyork.us',
          dataset_id: 'fdpt-nzk4',
          limit: 1,
        }),
        createMockContext({ errors: queryDataset.errors, signal: controller.signal }),
      ),
    ).rejects.toBe(cancellation);
  });

  it('summarizes >5 renamed columns in notice while listing all of them in canvas_renamed_columns and format() (#83)', async () => {
    const staged = [
      { select: 'a', from: 'b', where: 'c', group: 'd', order: 'e', limit: 'f' },
      { select: 'a2', from: 'b2', where: 'c2', group: 'd2', order: 'e2', limit: 'f2' },
    ];
    mockQueryDataset.mockResolvedValue({
      rows: [staged[0]],
      rowCount: 1,
      domain: 'data.cdc.gov',
      assembledQuery: '$limit=1',
      fieldTypes: new Map(Object.keys(staged[0]!).map((k) => [k, 'text'])),
    });
    mockFetchStagingRows.mockResolvedValue(staged);
    const registerTable = vi
      .fn()
      .mockResolvedValue({ tableName: 'bbhn_4mdn_rows', rowCount: 2, columns: [] });
    setCanvas({
      acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas1234', isNew: true, registerTable }),
    } as unknown as DataCanvas);

    const result = await runToolContract(queryDataset, {
      domain: 'data.cdc.gov',
      dataset_id: 'bbhn-4mdn',
      limit: 1,
    });

    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.canvas_renamed_columns).toHaveLength(6);
    expect(String(sc.notice)).toContain('6 columns were renamed for canvas SQL');
    expect(String(sc.notice)).toContain('and 1 more; see canvas_renamed_columns');
    const text = contentText(result);
    for (const kw of ['select', 'from', 'where', 'group', 'order', 'limit']) {
      expect(text).toContain(`\`${kw}\` → \`${kw}_\``);
    }
  });

  it('quotes a whitespace-only renamed field name in the notice instead of emitting a blank span', async () => {
    mockQueryDataset.mockResolvedValue({
      rows: [{ '   ': 'v1' }],
      rowCount: 1,
      totalCount: 2,
      domain: 'data.cdc.gov',
      assembledQuery: '$limit=1',
      fieldTypes: new Map([['   ', 'text']]),
    });
    mockFetchStagingRows.mockResolvedValue([{ '   ': 'v1' }, { '   ': 'v2' }]);
    const registerTable = vi
      .fn()
      .mockResolvedValue({ tableName: 'bbhn_4mdn_rows', rowCount: 2, columns: [] });
    setCanvas({
      acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas1234', isNew: true, registerTable }),
    } as unknown as DataCanvas);

    const result = await runToolContract(queryDataset, {
      domain: 'data.cdc.gov',
      dataset_id: 'bbhn-4mdn',
      limit: 1,
    });

    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.canvas_renamed_columns).toEqual([{ field_name: '   ', canvas_name: 'col' }]);
    expect(String(sc.notice)).toContain('`"   "` → `col`');
    expect(String(sc.notice)).not.toContain('( → `col`');
  });
});
