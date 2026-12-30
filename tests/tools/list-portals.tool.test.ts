/**
 * @fileoverview Tests for the list-portals tool.
 * @module tests/tools/list-portals.tool.test
 */

import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { listPortals } from '@/mcp-server/tools/definitions/list-portals.tool.js';
import { contentText } from './content-text.js';

vi.mock('@/services/socrata/socrata-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/socrata/socrata-service.js')>()),
  getSocrataService: vi.fn(),
}));

import { KNOWN_PORTALS } from '@/services/socrata/known-portals.js';
import { getSocrataService } from '@/services/socrata/socrata-service.js';

const mockListPortals = vi.fn();
const mockService = { listPortals: mockListPortals };

const samplePortals = [
  {
    domain: 'data.seattle.gov',
    organization: 'City of Seattle',
    location: 'Seattle, Washington (WA), United States',
    datasetCount: 500,
  },
  {
    domain: 'data.cityofnewyork.us',
    organization: 'City of New York',
    location: 'New York City (NYC), New York (NY), United States',
    datasetCount: 2000,
  },
  {
    domain: 'data.sf.gov',
    organization: 'City of San Francisco',
    location: 'San Francisco (SF), California (CA), United States',
    datasetCount: 400,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  (getSocrataService as ReturnType<typeof vi.fn>).mockReturnValue(mockService);
  mockListPortals.mockResolvedValue(samplePortals);
});

describe('listPortals', () => {
  it('preserves literal domain fragments and punctuation-only misses', async () => {
    const result = await runToolContract(listPortals, { query: '.CITYOFNEWYORK.' });
    expect(result.structuredContent).toMatchObject({
      totalCount: 1,
      portals: [{ domain: 'data.cityofnewyork.us' }],
    });
    expect(contentText(result)).toContain('data.cityofnewyork.us');
    for (const query of ['???', '🗺️', '...', ',,']) {
      const miss = await runToolContract(listPortals, { query });
      expect(miss.structuredContent).toMatchObject({ totalCount: 0, portals: [] });
    }
  });

  it('renders Markdown query syntax as literal text in the empty-result notice', async () => {
    const ctx = createMockContext({ errors: listPortals.errors });
    await listPortals.handler(listPortals.input.parse({ query: '[x](https://example.com)' }), ctx);
    expect(getEnrichment(ctx)).toEqual({
      totalCount: 0,
      notice:
        'No portals matched "\\[x\\](https://example.com)". Try a broader term, omit the query to list all curated portals, or search an unlisted portal directly by passing its domain to socrata_find_datasets.',
    });
  });

  it('returns all portals when no filter is applied', async () => {
    const ctx = createMockContext({ errors: listPortals.errors });
    const input = listPortals.input.parse({});
    const result = await listPortals.handler(input, ctx);

    expect(result.portals).toHaveLength(3);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(3);
    expect(result.portals[0]!).toMatchObject({
      domain: 'data.seattle.gov',
      organization: 'City of Seattle',
      dataset_count: 500,
    });
  });

  it.each([
    ['NYC', 'data.cityofnewyork.us'],
    ['York City NEW', 'data.cityofnewyork.us'],
    ['Seattle, WA', 'data.seattle.gov'],
    ['Cálifornia  San\nFrancisco', 'data.sf.gov'],
    ['WA data.seattle.gov', 'data.seattle.gov'],
    ['Seattle, United States', 'data.seattle.gov'],
  ])('matches %s across the domain, organization and location (#101)', async (query, domain) => {
    const result = await runToolContract(listPortals, { query });
    expect(result.structuredContent).toMatchObject({ totalCount: 1, portals: [{ domain }] });
    expect(contentText(result)).toContain(domain);
  });

  it('renders location and filters before paging, requiring every word (#101)', async () => {
    const result = await runToolContract(listPortals, {
      query: 'United States',
      limit: 1,
      offset: 1,
    });
    expect(result.structuredContent).toMatchObject({
      totalCount: 3,
      portals: [
        {
          domain: 'data.cityofnewyork.us',
          location: 'New York City (NYC), New York (NY), United States',
        },
      ],
    });
    expect(contentText(result)).toContain('New York City (NYC), New York (NY), United States');
    const miss = await runToolContract(listPortals, { query: 'New York Seattle' });
    expect(miss.structuredContent).toMatchObject({ totalCount: 0, portals: [] });
    expect(contentText(miss)).toContain('No portals matched');
  });

  it('prefers a direct place match over words split across unrelated names', async () => {
    mockListPortals.mockResolvedValue([
      ...samplePortals,
      {
        domain: 'data.buffalony.gov',
        organization: 'City of Buffalo',
        location: 'Buffalo, New York (NY), United States',
        datasetCount: 1,
      },
    ]);
    for (const query of ['New York City', 'City New York']) {
      const result = await runToolContract(listPortals, { query });
      expect(result.structuredContent).toMatchObject({
        totalCount: 1,
        portals: [{ domain: 'data.cityofnewyork.us' }],
      });
    }
  });

  it.each(['USA', 'U.S.', 'US', 'U.S.A.'])('recognizes %s as United States', async (query) => {
    const result = await runToolContract(listPortals, { query });
    expect(result.structuredContent).toMatchObject({ totalCount: 3 });
  });

  it.each([
    ['LA CA', ['data.lacity.org']],
    ['New York State', ['data.ny.gov', 'health.data.ny.gov']],
    ['United States of America CDC', ['data.cdc.gov']],
    ['\u0300', []],
    ['WA state', ['data.wa.gov']],
    ['California county', ['data.sf.gov', 'data.sccgov.org']],
    ['New York City', ['data.cityofnewyork.us']],
    ['N.Y.C.', ['data.cityofnewyork.us']],
    ['NYC NYC', ['data.cityofnewyork.us']],
    ['IL Chicago', ['data.cityofchicago.org']],
    ['City of Buffalo New York', ['data.buffalony.gov']],
    ['data.wa.gov', ['data.wa.gov']],
    ['WA data.wa.gov', ['data.wa.gov']],
    ['Seattle OR', []],
    ['España', ['analisi.transparenciacatalunya.cat']],
    [
      'Italia',
      ['www.dati.lombardia.it', 'hub.dati.lombardia.it', 'www.dati.friuliveneziagiulia.it'],
    ],
  ] as const)('matches jurisdictions across fields for %s', async (query, expected) => {
    mockListPortals.mockResolvedValue(KNOWN_PORTALS.map((p) => ({ ...p, datasetCount: 0 })));
    const result = await runToolContract(listPortals, { query });
    expect(result.structuredContent).toMatchObject({
      totalCount: expected.length,
      portals: expected.map((domain) => ({ domain })),
    });
    for (const domain of expected) expect(contentText(result)).toContain(domain);
  });

  it('filters portals by query (case-insensitive)', async () => {
    const ctx = createMockContext({ errors: listPortals.errors });
    const input = listPortals.input.parse({ query: 'seattle' });
    const result = await listPortals.handler(input, ctx);

    expect(result.portals).toHaveLength(1);
    expect(result.portals[0]!.domain).toBe('data.seattle.gov');
  });

  it('returns enrichment notice when filter matches nothing', async () => {
    const ctx = createMockContext({ errors: listPortals.errors });
    const input = listPortals.input.parse({ query: 'xyznotreal' });
    const result = await listPortals.handler(input, ctx);

    expect(result.portals).toHaveLength(0);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(0);
    expect(enrichment.notice).toBeDefined();
    expect(enrichment.notice).toContain('xyznotreal');
  });

  it('names the offset as past the end of the portals on an empty page (#52)', async () => {
    const result = await runToolContract(listPortals, { offset: 100 });

    const notice = 'The offset 100 is past the end of the 3 portals. Page with an offset below 3.';
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.portals).toEqual([]);
    expect(sc.totalCount).toBe(3);
    expect(sc.notice).toBe(notice);
    const text = contentText(result);
    expect(text).toContain(`> ${notice}`);
    expect(text).not.toContain('No portals available');
  });

  it('counts only the portals the query matched, in the singular for one (#52)', async () => {
    const result = await runToolContract(listPortals, { query: 'seattle', offset: 5 });

    expect((result.structuredContent as Record<string, unknown>).notice).toBe(
      'The offset 5 is past the end of the 1 matching portal. Page with an offset below 1.',
    );
  });

  it('applies pagination via offset and limit', async () => {
    const ctx = createMockContext({ errors: listPortals.errors });
    const input = listPortals.input.parse({ limit: 2, offset: 1 });
    const result = await listPortals.handler(input, ctx);

    expect(result.portals).toHaveLength(2);
    // offset=1 skips first portal (seattle), returns NY and SF
    expect(result.portals[0]!.domain).toBe('data.cityofnewyork.us');
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(3);
  });

  it('handles portals with no organization (sparse payload)', async () => {
    mockListPortals.mockResolvedValue([
      { domain: 'data.example.gov', location: 'United States', datasetCount: 100 }, // no organization
    ]);
    const ctx = createMockContext({ errors: listPortals.errors });
    const input = listPortals.input.parse({});
    const result = await listPortals.handler(input, ctx);

    expect(result.portals[0]!.organization).toBeUndefined();
    expect(result.portals[0]!.dataset_count).toBe(100);
  });

  it('passes through a genuine zero count and a null (unavailable) count untouched', async () => {
    mockListPortals.mockResolvedValue([
      { domain: 'data.seattle.gov', organization: 'City of Seattle', datasetCount: 0 },
      {
        domain: 'data.gov',
        organization: 'U.S. Federal Government (data.gov)',
        datasetCount: null,
      },
    ]);
    const ctx = createMockContext({ errors: listPortals.errors });
    const input = listPortals.input.parse({});
    const result = await listPortals.handler(input, ctx);

    expect(result.portals[0]!.dataset_count).toBe(0);
    expect(result.portals[1]!.dataset_count).toBeNull();
  });

  it('formats portals as a markdown table', () => {
    const output = {
      portals: [
        {
          domain: 'data.seattle.gov',
          organization: 'City of Seattle',
          location: 'Seattle, Washington (WA), United States',
          dataset_count: 500,
        },
        {
          domain: 'data.sf.gov',
          location: 'San Francisco (SF), California (CA), United States',
          dataset_count: 400,
        },
      ],
    };
    const blocks = listPortals.format!(output);
    expect(blocks.some((b) => b.type === 'text')).toBe(true);
    const text = (blocks[0] as { text?: string }).text ?? '';
    expect(text).toContain('data.seattle.gov');
    expect(text).toContain('City of Seattle');
    expect(text).toContain('data.sf.gov');
  });

  it('formats empty result as empty text', () => {
    const output = { portals: [] };
    const blocks = listPortals.format!(output);
    expect(blocks.some((b) => b.type === 'text')).toBe(true);
  });

  it('renders 0 as a real count and null as unavailable in the table', () => {
    const output = {
      portals: [
        {
          domain: 'data.seattle.gov',
          organization: 'City of Seattle',
          location: 'Seattle, Washington (WA), United States',
          dataset_count: 0,
        },
        { domain: 'data.gov', location: 'United States', dataset_count: null },
      ],
    };
    const blocks = listPortals.format!(output);
    const text = (blocks[0] as { text?: string }).text ?? '';
    expect(text).toContain('| data.seattle.gov | City of Seattle | 0 |');
    expect(text).toContain('| data.gov | — | unavailable |');
  });

  // Reproducing tests for #91 dynamic portal count, direct-domain guidance, and 2-page pagination.
  it('describes the dynamic curated count (61) and direct domain search in socrata_find_datasets (#91)', () => {
    expect(listPortals.description).toContain('curated list of 61 well-known portals');
    expect(listPortals.description).toMatch(/unlisted portals.*domain.*socrata_find_datasets/i);
  });

  it('notes direct domain search in the empty-filter notice on both structuredContent and content[] (#91)', async () => {
    const result = await runToolContract(listPortals, { query: 'xyznotreal' });
    const sc = result.structuredContent as {
      portals: unknown[];
      totalCount: number;
      notice?: string;
    };
    expect(sc.portals).toEqual([]);
    expect(sc.totalCount).toBe(0);
    expect(sc.notice).toMatch(/unlisted portal.*domain.*socrata_find_datasets/i);
    expect(contentText(result)).toContain(`> ${sc.notice}`);
  });

  it('paginates 61 portals across page 1 (50) and page 2 (11) with exact totalCount and past-end notice (#91)', async () => {
    const sixtyOne = Array.from({ length: 61 }, (_, i) => ({
      domain: `data.portal${i}.gov`,
      organization: `Portal ${i}`,
      location: 'United States',
      datasetCount: i + 1,
    }));
    mockListPortals.mockResolvedValue(sixtyOne);

    const all = await runToolContract(listPortals, {});
    expect(all.structuredContent).toMatchObject({ totalCount: 61 });
    expect(all.structuredContent).toHaveProperty('portals.length', 61);
    expect(contentText(all)).toContain('data.portal60.gov');

    const page1 = await runToolContract(listPortals, { limit: 50 });
    const sc1 = page1.structuredContent as { portals: { domain: string }[]; totalCount: number };
    expect(sc1.totalCount).toBe(61);
    expect(sc1.portals).toHaveLength(50);
    expect(sc1.portals[0]?.domain).toBe('data.portal0.gov');
    expect(sc1.portals[49]?.domain).toBe('data.portal49.gov');

    const page2 = await runToolContract(listPortals, { offset: 50 });
    const sc2 = page2.structuredContent as { portals: { domain: string }[]; totalCount: number };
    expect(sc2.totalCount).toBe(61);
    expect(sc2.portals).toHaveLength(11);
    expect(sc2.portals[0]?.domain).toBe('data.portal50.gov');
    expect(sc2.portals[10]?.domain).toBe('data.portal60.gov');

    const pastEnd = await runToolContract(listPortals, { offset: 61 });
    const scEnd = pastEnd.structuredContent as {
      portals: unknown[];
      totalCount: number;
      notice?: string;
    };
    expect(scEnd.portals).toEqual([]);
    expect(scEnd.totalCount).toBe(61);
    expect(scEnd.notice).toBe(
      'The offset 61 is past the end of the 61 portals. Page with an offset below 61.',
    );
  });
});
