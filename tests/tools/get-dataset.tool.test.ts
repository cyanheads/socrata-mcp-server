/**
 * @fileoverview Tests for the get-dataset tool.
 * @module tests/tools/get-dataset.tool.test
 */

import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import MarkdownIt from 'markdown-it';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssetTypeSchema } from '@/mcp-server/asset-type-schema.js';
import { getDataset } from '@/mcp-server/tools/definitions/get-dataset.tool.js';
import { expectLinearCost } from '../linear-cost.js';
import { contentText } from './content-text.js';

vi.mock('@/services/socrata/socrata-service.js', () => ({
  getSocrataService: vi.fn(),
}));

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: vi.fn().mockReturnValue({ defaultDomain: 'data.seattle.gov' }),
}));

import { getSocrataService } from '@/services/socrata/socrata-service.js';

const mockGetDataset = vi.fn();
const mockService = { getDataset: mockGetDataset };

beforeEach(() => {
  vi.clearAllMocks();
  (getSocrataService as ReturnType<typeof vi.fn>).mockReturnValue(mockService);
});

describe('getDataset', () => {
  it('preserves portal data as labeled JSON, with only the attribution URL active', async () => {
    const customMetadata = {
      'Additional Resources': { 'See Also': 'A', 'See Also ': ' B ' },
      ['__proto__']: { constructor: 'saved', ['__proto__']: 'value' },
      constructor: { '```\n# Heading': '[go](https://example.org)' },
    };
    const attribution = 'City\n# Heading';
    mockGetDataset.mockResolvedValue({
      datasetId: '85ca-t3if',
      domain: 'data.cityofchicago.org',
      name: 'Chicago',
      tags: [],
      columns: [],
      attribution,
      attributionLink: 'http://www.chicago.gov',
      customMetadata,
    });
    const result = await runToolContract(getDataset, { dataset_id: '85ca-t3if' });
    expect(result.structuredContent).toHaveProperty('custom_metadata', customMetadata);
    expect(result.structuredContent).toHaveProperty('attribution', attribution);
    expect(result.structuredContent).toHaveProperty('attribution_link', 'http://www.chicago.gov');
    expect(contentText(result)).toContain('**Portal metadata:**');
    const tokens = new MarkdownIt().parse(contentText(result), {});
    expect(tokens.filter((t) => t.type === 'fence').map((t) => JSON.parse(t.content))).toEqual([
      { attribution, custom_metadata: customMetadata },
    ]);
    expect(
      tokens
        .flatMap((t) => t.children ?? [])
        .filter((t) => t.type === 'link_open')
        .map((t) => t.attrGet('href')),
    ).toEqual(['http://www.chicago.gov']);
  });

  it('keeps a non-web attribution link inert even when supplied alone', async () => {
    const attributionLink = 'javascript:alert(1)\n# Heading';
    mockGetDataset.mockResolvedValue({
      datasetId: '85ca-t3if',
      domain: 'data.cityofchicago.org',
      name: 'Chicago',
      tags: [],
      columns: [],
      attributionLink,
    });
    const result = await runToolContract(getDataset, { dataset_id: '85ca-t3if' });
    expect(result.structuredContent).toHaveProperty('attribution_link', attributionLink);
    const html = new MarkdownIt().render(contentText(result));
    expect(html).toContain('javascript:alert(1)');
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('<h1');
  });

  it.each([null, [], 'string', { group: [] }, { group: { field: 42 } }])(
    'rejects invalid custom metadata in the shared schema: %j',
    (payload) => {
      expect(getDataset.output.shape.custom_metadata.safeParse(payload).success).toBe(false);
    },
  );

  it('describes comparisons with the type names returned by views', () => {
    for (const description of [
      getDataset.description,
      getDataset.output.shape.columns.element.shape.data_type.description,
    ]) {
      for (const term of [
        'number',
        'text',
        'calendar_date',
        'floating_timestamp',
        "'2026-10-01'",
      ]) {
        expect(description).toContain(term);
      }
    }
  });

  it('rejects a malformed dataset ID at input validation, naming the four-by-four form', () => {
    const parsed = getDataset.input.safeParse({ dataset_id: 'not-valid-id' });

    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues).toEqual([
      expect.objectContaining({
        path: ['dataset_id'],
        message: expect.stringContaining('four-by-four'),
      }),
    ]);
  });

  it('returns full dataset metadata for valid ID', async () => {
    const ctx = createMockContext({ errors: getDataset.errors });
    mockGetDataset.mockResolvedValue({
      datasetId: 'kzjm-xkqj',
      domain: 'data.seattle.gov',
      name: 'Seattle 911 Incidents',
      tags: ['public safety'],
      rowCount: 150000,
      columns: [
        { fieldName: 'incident_type', dataType: 'Text' },
        { fieldName: 'incident_date', dataType: 'Calendar date' },
      ],
    });

    const input = getDataset.input.parse({ dataset_id: 'kzjm-xkqj' });
    const result = await getDataset.handler(input, ctx);

    expect(result.dataset_id).toBe('kzjm-xkqj');
    expect(result.name).toBe('Seattle 911 Incidents');
    expect(result.columns).toHaveLength(2);
    expect(result.columns[0]!).toMatchObject({ field_name: 'incident_type', data_type: 'Text' });
  });

  it('handles sparse upstream metadata (no optional fields)', async () => {
    const ctx = createMockContext({ errors: getDataset.errors });
    mockGetDataset.mockResolvedValue({
      datasetId: 'aaaa-1111',
      domain: 'data.example.gov',
      name: 'Minimal Dataset',
      tags: [],
      columns: [],
      // rowCount, rowCountSource, description, category, dataUpdatedAt, license absent
    });

    const input = getDataset.input.parse({ dataset_id: 'aaaa-1111' });
    const result = await getDataset.handler(input, ctx);

    expect(result.dataset_id).toBe('aaaa-1111');
    expect(result.row_count).toBeUndefined();
    expect(result.row_count_source).toBeUndefined();
    expect(result.description).toBeUndefined();
  });

  it('maps a derived row count and its source through to the output', async () => {
    const ctx = createMockContext({ errors: getDataset.errors });
    mockGetDataset.mockResolvedValue({
      datasetId: 'ijzp-q8t2',
      domain: 'data.cityofchicago.org',
      name: 'Crimes - 2001 to Present',
      tags: [],
      rowCount: 8585919,
      rowCountSource: 'column_cached_contents',
      columns: [],
    });

    const input = getDataset.input.parse({ dataset_id: 'ijzp-q8t2' });
    const result = await getDataset.handler(input, ctx);

    expect(result.row_count).toBe(8585919);
    expect(result.row_count_source).toBe('column_cached_contents');
  });

  it('format renders the row count with its source', () => {
    const output = {
      dataset_id: 'ijzp-q8t2',
      domain: 'data.cityofchicago.org',
      name: 'Crimes - 2001 to Present',
      tags: [],
      row_count: 8585919,
      row_count_source: 'column_cached_contents' as const,
      columns: [],
    };
    const blocks = getDataset.format!(output);
    const text = (blocks[0] as { text?: string }).text ?? '';
    expect(text).toContain('8,585,919');
    expect(text).toContain('source: column_cached_contents');
  });

  describe('renders upstream text in full, still framed (#19)', () => {
    // Two lines, 2,462 characters in all — past the old 2,000-character blockquote cap.
    const longDescription = `${'a'.repeat(1500)}\n${'b'.repeat(960)}Z`;
    // 417 characters with a pipe and a newline — past the old 400-character cell cap.
    const longColumnDescription = `${'c'.repeat(300)} x|y \n${'d'.repeat(110)}W`;
    const output = {
      dataset_id: 'ijzp-q8t2',
      domain: 'data.cityofchicago.org',
      name: 'Crimes - 2001 to Present',
      tags: [],
      description: longDescription,
      columns: [
        { field_name: 'census_block_2020', data_type: 'Text', description: longColumnDescription },
      ],
    };
    const text = () => (getDataset.format!(output)[0] as { text?: string }).text ?? '';

    it('carries the whole dataset description, every line blockquoted', () => {
      expect(longDescription).toHaveLength(2462);
      expect(text()).toContain(`> ${'a'.repeat(1500)}\n> ${'b'.repeat(960)}Z`);
      expect(text()).not.toContain('[truncated]');
    });

    it('carries the whole column description with pipes and newlines escaped', () => {
      expect(longColumnDescription).toHaveLength(417);
      expect(text()).toContain(`${'c'.repeat(300)} x\\|y&#32;&#10;${'d'.repeat(110)}W |`);
      expect(text()).not.toContain('[truncated]');
    });

    it('carries the whole dataset name in the heading, newlines collapsed', () => {
      const longName = `${'n'.repeat(250)}\nEND`;
      const rendered =
        (getDataset.format!({ ...output, name: longName })[0] as { text?: string }).text ?? '';
      expect(rendered).toContain(`## "${'n'.repeat(250)} END"`);
      expect(rendered).not.toContain('[truncated]');
    });
  });

  it('formats output with ID, domain, column table', () => {
    const output = {
      dataset_id: 'kzjm-xkqj',
      domain: 'data.seattle.gov',
      name: 'Seattle 911 Incidents',
      tags: ['public safety'],
      columns: [
        { field_name: 'incident_type', data_type: 'Text' },
        { field_name: 'year', data_type: 'Number' },
      ],
    };
    const blocks = getDataset.format!(output);
    expect(blocks.some((b) => b.type === 'text')).toBe(true);
    const text = (blocks[0] as { text?: string }).text ?? '';
    expect(text).toContain('kzjm-xkqj');
    expect(text).toContain('data.seattle.gov');
    expect(text).toContain('incident_type');
    expect(text).toContain('Text');
  });
});

/** The rendered text for one column named `fieldName`. */
const render = (fieldName: string) =>
  (
    getDataset.format!({
      dataset_id: 'aaaa-1111',
      domain: 'data.example.gov',
      name: 'x',
      tags: [],
      columns: [{ field_name: fieldName, data_type: 'Text' }],
    })[0] as { text?: string }
  ).text ?? '';

describe('the Columns table Field cell reads back as the column’s field_name', () => {
  const markdownIt = new MarkdownIt();

  /** The inline tokens of the first cell of each Columns body row, as markdown-it 15 parses `markdown`. */
  function fieldCells(markdown: string): { type: string; content: string }[][] {
    const cells: { type: string; content: string }[][] = [];
    const tokens = markdownIt.parse(markdown, {});
    let inBody = false;
    tokens.forEach((token, i) => {
      if (token.type === 'tbody_open') inBody = true;
      if (token.type === 'tbody_close') inBody = false;
      if (
        inBody &&
        token.type === 'inline' &&
        tokens[i - 1]?.type === 'td_open' &&
        tokens[i - 2]?.type === 'tr_open'
      ) {
        cells.push((token.children ?? []).map(({ type, content }) => ({ type, content })));
      }
    });
    return cells;
  }

  it.each([
    ['a SoQL field name', 'incident_type'],
    ['a computed-region name', ':@computed_region_afba_4m32'],
    ['a pipe', 'a|b'],
  ])('as a code span: %s (characterization)', (_l, name) => {
    expect(fieldCells(render(name))).toEqual([[{ type: 'code_inline', content: name }]]);
  });

  it.each([
    ['doubled underscores', 'a__b'],
    ['an asterisk', 'x*y'],
    ['a leading underscore', '_lead'],
    ['a backtick', 'tick`x'],
    ['only a backtick', '`'],
    ['edge spaces', ' sp '],
    ['only spaces', '   '],
    ['a trailing backslash', 'end\\'],
    ['entity-shaped text', '&#10; &amp;'],
    ['markup', '<b>x</b>'],
  ])('as a code span: %s', (_l, name) => {
    expect(fieldCells(render(name))).toEqual([[{ type: 'code_inline', content: name }]]);
  });

  it.each([
    ['a line feed', 'two\nlines'],
    ['CRLF', 'a\r\nb'],
    ['a lone CR', 'a\rb'],
    ['markup across a break', '*x\n*|y'],
    // GFM parsers differ on whether `\\|` splits a cell, so no code span carries it.
    ['a backslash before a pipe', 'a\\|b'],
  ])('as escaped text when a code span cannot carry it: %s', (_l, name) => {
    expect(fieldCells(render(name))).toEqual([[{ type: 'text', content: name }]]);
  });
});

describe('the Columns table Field cell cost', () => {
  it.each([
    ['a long digit run', (n: number) => '1'.repeat(n)],
    ['one long line ending in a break', (n: number) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['a CRLF after every two spaces', (n: number) => '  \r\n'.repeat(n / 4)],
    ['a backslash run with no pipe', (n: number) => '\\'.repeat(n)],
    ['a pipe at every character', (n: number) => '|'.repeat(n)],
    ['a backtick run', (n: number) => '`'.repeat(n)],
    ['pipes ending in a backslash and a pipe', (n: number) => `${'|'.repeat(n - 2)}\\|`],
  ])('renders a field name of %s in linear time', { timeout: 0 }, (_label, make) => {
    expectLinearCost((size) => {
      const name = make(size);
      return () => render(name);
    });
  });
});

describe('getDataset asset_type from the views response, through the real service (#68)', () => {
  beforeEach(async () => {
    const { SocrataService } = await vi.importActual<
      typeof import('@/services/socrata/socrata-service.js')
    >('@/services/socrata/socrata-service.js');
    (getSocrataService as ReturnType<typeof vi.fn>).mockReturnValue(new SocrataService());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Answer the views request with live-shaped metadata plus `extra`. */
  function serveViews(id: string, extra: Record<string, unknown>) {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(Response.json({ id, name: 'NJ asset', columns: [], ...extra })),
    );
  }

  it.each([
    ['a7mk-8suc', 'map'],
    ['t6tk-mr48', 'dataset'],
  ])('reports %s as %s on both surfaces', async (datasetId, assetType) => {
    serveViews(datasetId, { assetType });

    const result = await runToolContract(getDataset, {
      domain: 'data.nj.gov',
      dataset_id: datasetId,
    });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { asset_type?: string }).asset_type).toBe(assetType);
    expect(contentText(result)).toContain(
      `**ID:** ${datasetId} | **Domain:** data.nj.gov | **Type:** ${assetType}\n`,
    );
  });

  it('omits asset_type and the Type label when the views response carries none', async () => {
    serveViews('a7mk-8suc', {});

    const result = await runToolContract(getDataset, {
      domain: 'data.nj.gov',
      dataset_id: 'a7mk-8suc',
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).not.toHaveProperty('asset_type');
    expect(contentText(result)).toContain('**ID:** a7mk-8suc | **Domain:** data.nj.gov\n');
    expect(contentText(result)).not.toContain('**Type:**');
  });

  it('describes asset_type with the shared catalog asset-type text', () => {
    expect(getDataset.output.shape.asset_type.description).toBe(AssetTypeSchema.description);
    expect(AssetTypeSchema.description).toContain(
      'Only dataset and filter answer socrata_query_dataset with rows',
    );
  });
});

describe('getDataset canonical_dataset_id for an alias ID, through the real service (#70)', () => {
  beforeEach(async () => {
    const { SocrataService } = await vi.importActual<
      typeof import('@/services/socrata/socrata-service.js')
    >('@/services/socrata/socrata-service.js');
    (getSocrataService as ReturnType<typeof vi.fn>).mockReturnValue(new SocrataService());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** data.nj.gov `/api/views/5it6-gc2r.json` (live 2026-11-08, trimmed): same host, `t6tk-mr48`'s `id`. */
  function serveViews(id: string) {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(
        Response.json({
          id,
          name: 'Vehicle Inspection Facility Locations',
          assetType: 'dataset',
          columns: [
            { fieldName: 'geocoded_column', dataTypeName: 'point' },
            { fieldName: 'geocoded_column_address', dataTypeName: 'text' },
          ],
        }),
      ),
    );
  }

  it('returns the requested ID with the record’s own beside it, on both surfaces', async () => {
    serveViews('t6tk-mr48');

    const result = await runToolContract(getDataset, {
      domain: 'data.nj.gov',
      dataset_id: '5it6-gc2r',
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      dataset_id: '5it6-gc2r',
      canonical_dataset_id: 't6tk-mr48',
      name: 'Vehicle Inspection Facility Locations',
      columns: [
        { field_name: 'geocoded_column', data_type: 'point' },
        { field_name: 'geocoded_column_address', data_type: 'text' },
      ],
    });
    expect(contentText(result)).toContain(
      '**ID:** 5it6-gc2r | **Domain:** data.nj.gov | **Type:** dataset | **Canonical ID:** t6tk-mr48\n',
    );
  });

  it('omits canonical_dataset_id and the Canonical ID label when the record echoes the requested ID', async () => {
    serveViews('5it6-gc2r');

    const result = await runToolContract(getDataset, {
      domain: 'data.nj.gov',
      dataset_id: '5it6-gc2r',
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).not.toHaveProperty('canonical_dataset_id');
    expect(contentText(result)).toContain(
      '**ID:** 5it6-gc2r | **Domain:** data.nj.gov | **Type:** dataset\n',
    );
    expect(contentText(result)).not.toContain('**Canonical ID:**');
  });

  it('renders a canonical_dataset_id in format() alone', () => {
    const text =
      (
        getDataset.format!({
          dataset_id: '5it6-gc2r',
          canonical_dataset_id: 't6tk-mr48',
          domain: 'data.nj.gov',
          name: 'x',
          tags: [],
          columns: [],
        })[0] as { text?: string }
      ).text ?? '';

    expect(text).toContain(
      '**ID:** 5it6-gc2r | **Domain:** data.nj.gov | **Canonical ID:** t6tk-mr48\n',
    );
  });
});

describe('getDataset view_query from the views response, through the real service (#88)', () => {
  const md = new MarkdownIt();
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    const { SocrataService } = await vi.importActual<
      typeof import('@/services/socrata/socrata-service.js')
    >('@/services/socrata/socrata-service.js');
    (getSocrataService as ReturnType<typeof vi.fn>).mockReturnValue(new SocrataService());
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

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
      'Chicago single-line backticks (n4bx-5kf6)',
      'data.cityofchicago.org',
      'n4bx-5kf6',
      CHICAGO_QUERY,
      'inline',
    ],
    ['WA aggregation with backticks (k5r7-nvip)', 'data.wa.gov', 'k5r7-nvip', WA_QUERY, 'inline'],
    [
      'single-line triple backticks',
      'data.example.gov',
      'aaaa-1111',
      'SELECT `a` WHERE `note` = "```raw```"',
      'inline',
    ],
    [
      'SF 51-line multiline with backticks (f2jc-ivnc)',
      'data.sf.gov',
      'f2jc-ivnc',
      SF_MULTILINE_QUERY,
      'fence',
    ],
    [
      'multiline containing triple backticks',
      'data.example.gov',
      'bbbb-2222',
      'SELECT `a`\nWHERE `b` = "```\n# Heading"',
      'fence',
    ],
  ] as const)(
    'returns and round-trips %s on both surfaces in one request',
    async (_label, domain, datasetId, queryString, mode) => {
      fetchSpy.mockResolvedValue(
        Response.json({
          id: datasetId,
          name: 'Filtered View',
          assetType: 'filter',
          queryString,
          columns: [],
        }),
      );

      const result = await runToolContract(getDataset, { domain, dataset_id: datasetId });

      expect(result.isError).toBeFalsy();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(result.structuredContent).toMatchObject({ view_query: queryString });

      const text = contentText(result);
      expect(text).toContain('**View query:**');
      const tokens = md.parse(text, {});
      if (mode === 'inline') {
        const inlineCode = tokens
          .flatMap((t) => t.children ?? [])
          .filter((t) => t.type === 'code_inline')
          .map((t) => t.content);
        expect(inlineCode).toContain(queryString);
      } else {
        const fenced = tokens.filter((t) => t.type === 'fence').map((t) => t.content);
        expect(fenced).toContain(`${queryString}\n`);
        expect(tokens.some((t) => t.type === 'heading_open' && t.tag === 'h1')).toBe(false);
      }
    },
  );

  it.each([
    ['filter without queryString (i98e-djp9)', 'data.sf.gov', 'i98e-djp9', { assetType: 'filter' }],
    [
      'dataset without queryString (43nn-pn8j)',
      'data.cityofnewyork.us',
      '43nn-pn8j',
      { assetType: 'dataset' },
    ],
    [
      'whitespace-only queryString',
      'data.sf.gov',
      'cccc-3333',
      { assetType: 'filter', queryString: '  \n  ' },
    ],
  ])('omits view_query on both surfaces for %s', async (_label, domain, datasetId, extra) => {
    fetchSpy.mockResolvedValue(
      Response.json({ id: datasetId, name: 'View', columns: [], ...extra }),
    );

    const result = await runToolContract(getDataset, { domain, dataset_id: datasetId });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).not.toHaveProperty('view_query');
    expect(contentText(result)).not.toContain('**View query:**');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('AssetTypeSchema notes filtered views restrict rows or aggregate columns and expose view_query', () => {
    expect(AssetTypeSchema.description).toContain(
      'Only dataset and filter answer socrata_query_dataset with rows',
    );
    expect(AssetTypeSchema.description).toContain('view_query');
    expect(AssetTypeSchema.description).toContain('socrata_get_dataset');
    expect(AssetTypeSchema.description).toMatch(/restrict rows|aggregate columns/i);
  });
});

describe('getDataset url, file, and external_urls through the real service (#89)', () => {
  const md = new MarkdownIt();
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    const { SocrataService } = await vi.importActual<
      typeof import('@/services/socrata/socrata-service.js')
    >('@/services/socrata/socrata-service.js');
    (getSocrataService as ReturnType<typeof vi.fn>).mockReturnValue(new SocrataService());
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const linkHrefs = (text: string) =>
    md
      .parse(text, {})
      .flatMap((t) => t.children ?? [])
      .filter((t) => t.type === 'link_open')
      .map((t) => t.attrGet('href'));

  it('preserves update time independently of publication on a views record', async () => {
    fetchSpy.mockResolvedValueOnce(
      Response.json({
        id: '43nn-pn8j',
        createdAt: 1406920259,
        publicationDate: 1700000000,
        rowsUpdatedAt: 1600000000,
        provenance: 'official',
      }),
    );
    const result = await runToolContract(getDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: '43nn-pn8j',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toHaveProperty('data_updated_at', '2020-09-13T12:26:40.000Z');
    expect(contentText(result)).toContain('**Last updated:** 2020-09-13T12:26:40.000Z');
    expect(contentText(result)).not.toContain('2023-11-14');
    expect(result.structuredContent).toMatchObject({
      created_at: '2014-08-01T19:10:59.000Z',
      provenance: 'official',
    });
    expect(contentText(result)).toContain('**Created:** 2014-08-01T19:10:59.000Z');
    expect(contentText(result)).toContain('**Provenance:** official');
  });

  it('keeps creation when the update is out of range', async () => {
    fetchSpy.mockResolvedValueOnce(
      Response.json({ id: 'rcm3-fn58', createdAt: 1406920259, rowsUpdatedAt: 1e20 }),
    );
    const result = await runToolContract(getDataset, {
      domain: 'data.nola.gov',
      dataset_id: 'rcm3-fn58',
    });
    expect(result.structuredContent).toHaveProperty('dataset_id', 'rcm3-fn58');
    expect(result.structuredContent).toHaveProperty('created_at', '2014-08-01T19:10:59.000Z');
    expect(result.structuredContent).not.toHaveProperty('data_updated_at');
    expect(contentText(result)).not.toContain('**Last updated:**');
  });

  it.each([0, '0'] as const)(
    'reports epoch creation (%j) without a last update',
    async (createdAt) => {
      fetchSpy.mockResolvedValueOnce(
        Response.json({ id: 'rcm3-fn58', createdAt, provenance: '*community*' }),
      );
      const result = await runToolContract(getDataset, {
        domain: 'data.nola.gov',
        dataset_id: 'rcm3-fn58',
      });
      expect(result.structuredContent).toMatchObject({
        created_at: '1970-01-01T00:00:00.000Z',
        provenance: '*community*',
      });
      expect(result.structuredContent).not.toHaveProperty('data_updated_at');
      expect(contentText(result)).toContain('**Created:** 1970-01-01T00:00:00.000Z');
      expect(contentText(result)).toContain('**Provenance:** \\*community\\*');
      expect(contentText(result)).not.toContain('**Last updated:**');
    },
  );

  it.each([null, undefined, '  ', 'invalid', '0x123', '0b101', '0o777', true, 1e20])(
    'omits invalid creation %j and blank provenance without losing the record',
    async (createdAt) => {
      fetchSpy.mockResolvedValueOnce(
        Response.json({
          id: 'rcm3-fn58',
          createdAt,
          provenance: '  ',
          publicationDate: 1700000000,
        }),
      );
      const result = await runToolContract(getDataset, {
        domain: 'data.nola.gov',
        dataset_id: 'rcm3-fn58',
      });
      expect(result.structuredContent).toHaveProperty('dataset_id', 'rcm3-fn58');
      expect(result.structuredContent).not.toHaveProperty('created_at');
      expect(result.structuredContent).not.toHaveProperty('provenance');
      expect(contentText(result)).not.toContain('**Created:**');
      expect(contentText(result)).not.toContain('**Provenance:**');
    },
  );

  it('keeps hosted files, link targets and display-name fallbacks independent on sparse views', async () => {
    fetchSpy.mockResolvedValueOnce(
      Response.json({
        id: 't6tk-mr48',
        assetType: 'href',
        blobId: 'primary',
        metadata: { accessPoints: { html: 'https://example.org/source' } },
        columns: [{ name: 'Display only' }, { dataTypeName: 'point' }],
      }),
    );
    const result = await runToolContract(getDataset, {
      domain: 'data.nj.gov',
      dataset_id: '5it6-gc2r',
    });
    expect(result.structuredContent).toMatchObject({
      columns: [{ field_name: 'Display only' }, { field_name: 'point' }],
      file: { url: 'https://data.nj.gov/api/views/t6tk-mr48/files/primary' },
      external_urls: ['https://example.org/source'],
    });
    for (const key of ['attachments', 'row_label', 'row_identifier']) {
      expect(result.structuredContent).not.toHaveProperty(key);
    }
    expect(linkHrefs(contentText(result))).toEqual([
      'https://data.nj.gov/d/t6tk-mr48',
      'https://data.nj.gov/api/views/t6tk-mr48/files/primary',
      'https://example.org/source',
    ]);
  });

  it.each(['.', '..', '\ud800'])(
    'ignores a malformed file ID %j without losing the view',
    async (blobId) => {
      fetchSpy.mockResolvedValueOnce(Response.json({ id: 'aaaa-1111', blobId }));
      const result = await runToolContract(getDataset, {
        domain: 'data.nj.gov',
        dataset_id: 'aaaa-1111',
      });
      expect(result.structuredContent).toHaveProperty('dataset_id', 'aaaa-1111');
      expect(result.structuredContent).not.toHaveProperty('file');
      expect(linkHrefs(contentText(result))).toEqual(['https://data.nj.gov/d/aaaa-1111']);
    },
  );

  it('renders named and unnamed attachments in portal order alongside a hosted file', async () => {
    const name = ' C:\\data\\[report](https://evil.test) *v1* &amp;\r\n.pdf ';
    fetchSpy.mockResolvedValueOnce(
      Response.json({
        id: 't6tk-mr48',
        blobId: 'primary',
        metadata: {
          attachments: [
            { assetId: 'a/b ?', blobId: 'ignored', name, filename: 'other' },
            null,
            { assetId: '', blobId: 'legacy#1', filename: 'Legacy' },
            { assetId: 'unnamed' },
          ],
        },
      }),
    );
    const result = await runToolContract(getDataset, {
      domain: 'https://DATA.NJ.GOV/',
      dataset_id: '5IT6-GC2R',
    });
    const urls = [
      'https://data.nj.gov/api/views/t6tk-mr48/files/a%2Fb%20%3F',
      'https://data.nj.gov/api/assets/legacy%231',
      'https://data.nj.gov/api/views/t6tk-mr48/files/unnamed',
    ];
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toHaveProperty('attachments', [
      { name, url: urls[0] },
      { name: 'Legacy', url: urls[1] },
      { url: urls[2] },
    ]);
    const text = contentText(result);
    expect(linkHrefs(text)).toEqual([
      'https://data.nj.gov/d/t6tk-mr48',
      'https://data.nj.gov/api/views/t6tk-mr48/files/primary',
      ...urls,
    ]);
    const labels = md.parse(text, {}).flatMap((t) => {
      const tokens = t.children ?? [];
      if (tokens[0]?.type !== 'link_open') return [];
      expect(tokens.at(-1)?.type).toBe('link_close');
      return [
        tokens
          .slice(1, -1)
          .map((part) => (part.type === 'hardbreak' ? '\n' : part.content))
          .join(''),
      ];
    });
    expect(labels).toEqual([name, 'Legacy', 'Download']);
  });

  it('reports portal row semantics without a row count and keeps Markdown inert', async () => {
    const label = '[Visit](https://evil.test)\n# Heading';
    const key = 'key_*|value';
    fetchSpy.mockResolvedValueOnce(
      Response.json({
        id: 'erm2-nwe9',
        rowIdentifierColumnId: 73,
        metadata: { rowLabel: ` ${label} ` },
        columns: [
          { id: 42, fieldName: 'other' },
          { id: 73, fieldName: key },
        ],
      }),
    );
    const result = await runToolContract(getDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: 'erm2-nwe9',
    });
    expect(result.structuredContent).toMatchObject({ row_label: label, row_identifier: key });
    expect(result.structuredContent).not.toHaveProperty('row_count');
    const tokens = md.parse(contentText(result), {});
    expect(tokens.filter((t) => t.type === 'fence').map((t) => JSON.parse(t.content))).toEqual([
      { row_label: label, row_identifier: key },
    ]);
    expect(linkHrefs(contentText(result))).toEqual(['https://data.cityofnewyork.us/d/erm2-nwe9']);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('surfaces url and file download metadata on both surfaces for 7ruf-yihe in one request', async () => {
    fetchSpy.mockResolvedValue(
      Response.json({
        id: '7ruf-yihe',
        name: 'NYS Open Data Program Overview',
        assetType: 'file',
        viewType: 'blobby',
        blobId: '7bc69e70-7f8f-42be-9ef5-c01d3c2a56c8',
        blobFilename: 'OpenDataProgramOverview v2.0 April 2026.pdf',
        blobMimeType: 'application/pdf',
        blobFileSize: 229223,
        columns: [],
      }),
    );

    const result = await runToolContract(getDataset, {
      domain: 'data.ny.gov',
      dataset_id: '7ruf-yihe',
    });

    expect(result.isError).toBeFalsy();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toMatchObject({
      dataset_id: '7ruf-yihe',
      url: 'https://data.ny.gov/d/7ruf-yihe',
      file: {
        url: 'https://data.ny.gov/api/views/7ruf-yihe/files/7bc69e70-7f8f-42be-9ef5-c01d3c2a56c8',
        name: 'OpenDataProgramOverview v2.0 April 2026.pdf',
        mime_type: 'application/pdf',
        size_bytes: 229223,
      },
    });
    expect(result.structuredContent).not.toHaveProperty('external_urls');

    const text = contentText(result);
    expect(linkHrefs(text)).toEqual([
      'https://data.ny.gov/d/7ruf-yihe',
      'https://data.ny.gov/api/views/7ruf-yihe/files/7bc69e70-7f8f-42be-9ef5-c01d3c2a56c8',
    ]);
    expect(text).toContain('OpenDataProgramOverview v2.0 April 2026.pdf');
    expect(text).toContain('application/pdf');
    expect(text).toContain('229,223 bytes');
  });

  it('handles minimal file metadata, zero size_bytes, and escapes Markdown in filename and mime_type', async () => {
    fetchSpy.mockResolvedValueOnce(
      Response.json({
        id: 'aaaa-1111',
        name: 'Special File',
        assetType: 'file',
        blobId: 'blob-1',
        blobFilename: '[report](https://evil.test) *v1*.pdf',
        blobMimeType: 'application/x-*custom*',
        blobFileSize: 0,
        columns: [],
      }),
    );

    const result = await runToolContract(getDataset, {
      domain: 'data.ny.gov',
      dataset_id: 'aaaa-1111',
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      file: {
        url: 'https://data.ny.gov/api/views/aaaa-1111/files/blob-1',
        name: '[report](https://evil.test) *v1*.pdf',
        mime_type: 'application/x-*custom*',
        size_bytes: 0,
      },
    });
    const text = contentText(result);
    expect(linkHrefs(text)).toEqual([
      'https://data.ny.gov/d/aaaa-1111',
      'https://data.ny.gov/api/views/aaaa-1111/files/blob-1',
    ]);
    const html = md.render(text);
    expect(html).not.toContain('<em>');
    expect(html).not.toContain('href="https://evil.test"');
    expect(text).toContain('0 bytes');

    // Minimal file (blobId alone) renders Download without empty metadata parens.
    fetchSpy.mockResolvedValueOnce(
      Response.json({
        id: 'bbbb-2222',
        name: 'Minimal File',
        assetType: 'file',
        blobId: 'blob-2',
        columns: [],
      }),
    );
    const minimal = await runToolContract(getDataset, {
      domain: 'data.ny.gov',
      dataset_id: 'bbbb-2222',
    });
    expect(minimal.structuredContent).toMatchObject({
      file: { url: 'https://data.ny.gov/api/views/bbbb-2222/files/blob-2' },
    });
    expect(contentText(minimal)).toContain(
      '**File:** [Download](<https://data.ny.gov/api/views/bbbb-2222/files/blob-2>)\n',
    );
  });

  it('surfaces deduplicated external_urls on both surfaces for c5dk-m6ea, w3qt-9btr, and Markdown punctuation URLs', async () => {
    const nycUrl = 'http://www1.nyc.gov/site/nypd/stats/crime-statistics/citywide-crime-stats.page';
    fetchSpy.mockResolvedValueOnce(
      Response.json({
        id: 'c5dk-m6ea',
        name: 'Citywide Crime Statistics',
        assetType: 'href',
        viewType: 'href',
        metadata: {
          accessPoints: { shtml: nycUrl },
          additionalAccessPoints: [{ urls: { shtml: nycUrl } }],
        },
        columns: [],
      }),
    );
    const nyc = await runToolContract(getDataset, {
      domain: 'data.cityofnewyork.us',
      dataset_id: 'c5dk-m6ea',
    });
    expect(nyc.isError).toBeFalsy();
    expect(nyc.structuredContent).toMatchObject({
      url: 'https://data.cityofnewyork.us/d/c5dk-m6ea',
      external_urls: [nycUrl],
    });
    expect(linkHrefs(contentText(nyc))).toEqual([
      'https://data.cityofnewyork.us/d/c5dk-m6ea',
      nycUrl,
    ]);

    const seattleUrls = [
      'https://data-seattlecitygis.opendata.arcgis.com/datasets/b4a142f592e94d39a3bf787f3c112c1d_0',
      'https://services.arcgis.com/ZOyb2t4B0UYuYNYH/arcgis/rest/services/nma_nhoods_sub/FeatureServer',
      'https://data-seattlecitygis.opendata.arcgis.com/api/download/v1/items/b4a142f592e94d39a3bf787f3c112c1d/csv?layers=0',
      'https://data-seattlecitygis.opendata.arcgis.com/api/download/v1/items/b4a142f592e94d39a3bf787f3c112c1d/shapefile?layers=0',
      'https://data-seattlecitygis.opendata.arcgis.com/api/download/v1/items/b4a142f592e94d39a3bf787f3c112c1d/geojson?layers=0',
      'https://data-seattlecitygis.opendata.arcgis.com/api/download/v1/items/b4a142f592e94d39a3bf787f3c112c1d/kml?layers=0',
    ];
    fetchSpy.mockResolvedValueOnce(
      Response.json({
        id: 'w3qt-9btr',
        name: 'Neighborhood Map Atlas Neighborhoods',
        assetType: 'federated_href',
        viewType: 'href',
        metadata: {
          accessPoints: { 'text/html': seattleUrls[0] },
          additionalAccessPoints: seattleUrls.map((u, i) => ({ urls: { [`fmt_${i}`]: u } })),
        },
        columns: [],
      }),
    );

    const result = await runToolContract(getDataset, {
      domain: 'cos-data.seattle.gov',
      dataset_id: 'w3qt-9btr',
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      url: 'https://cos-data.seattle.gov/d/w3qt-9btr',
      external_urls: seattleUrls,
    });
    expect(linkHrefs(contentText(result))).toEqual([
      'https://cos-data.seattle.gov/d/w3qt-9btr',
      ...seattleUrls,
    ]);

    // URL with Markdown punctuation (), [], <>, spaces round-trips cleanly via markdownLink.
    const punctUrl = 'https://example.org/files/a (1)/[b]/<c>?q=1';
    fetchSpy.mockResolvedValueOnce(
      Response.json({
        id: 'cccc-3333',
        name: 'Punct Link',
        assetType: 'href',
        metadata: { accessPoints: { html: punctUrl } },
        columns: [],
      }),
    );
    const punct = await runToolContract(getDataset, {
      domain: 'data.example.gov',
      dataset_id: 'cccc-3333',
    });
    expect(punct.structuredContent).toMatchObject({ external_urls: [punctUrl] });
    expect(linkHrefs(contentText(punct))).toEqual([
      'https://data.example.gov/d/cccc-3333',
      'https://example.org/files/a%20(1)/%5Bb%5D/%3Cc%3E?q=1',
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('uses canonical ID for url and file.url on alias 5it6-gc2r and keeps attribution_link separate', async () => {
    fetchSpy.mockResolvedValueOnce(
      Response.json({
        id: 't6tk-mr48',
        name: 'Vehicle Inspection Facility Locations',
        assetType: 'dataset',
        attribution: 'NJMVC',
        attributionLink: 'http://www.njmvc.gov',
        columns: [],
      }),
    );

    const result = await runToolContract(getDataset, {
      domain: 'data.nj.gov',
      dataset_id: '5it6-gc2r',
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      dataset_id: '5it6-gc2r',
      canonical_dataset_id: 't6tk-mr48',
      url: 'https://data.nj.gov/d/t6tk-mr48',
      attribution_link: 'http://www.njmvc.gov',
    });
    expect(result.structuredContent).not.toHaveProperty('file');
    expect(result.structuredContent).not.toHaveProperty('external_urls');
    expect(linkHrefs(contentText(result))).toEqual([
      'https://data.nj.gov/d/t6tk-mr48',
      'http://www.njmvc.gov',
    ]);

    // Alias pointing to a file asset builds file.url with canonical ID too.
    fetchSpy.mockResolvedValueOnce(
      Response.json({
        id: 't6tk-mr48',
        name: 'Alias File',
        assetType: 'file',
        blobId: 'blob-xyz',
        columns: [],
      }),
    );
    const aliasFile = await runToolContract(getDataset, {
      domain: 'data.nj.gov',
      dataset_id: '5it6-gc2r',
    });
    expect(aliasFile.structuredContent).toMatchObject({
      dataset_id: '5it6-gc2r',
      canonical_dataset_id: 't6tk-mr48',
      url: 'https://data.nj.gov/d/t6tk-mr48',
      file: { url: 'https://data.nj.gov/api/views/t6tk-mr48/files/blob-xyz' },
    });
  });
});
