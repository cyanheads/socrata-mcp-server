/**
 * @fileoverview Tests for the dataset resource.
 * @module tests/mcp-server/resources/definitions/dataset.resource.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssetTypeSchema } from '@/mcp-server/asset-type-schema.js';
import { datasetResource } from '@/mcp-server/resources/definitions/dataset.resource.js';

vi.mock('@/services/socrata/socrata-service.js', () => ({
  getSocrataService: vi.fn(),
}));

import { getSocrataService } from '@/services/socrata/socrata-service.js';

const mockGetDataset = vi.fn();
const mockService = { getDataset: mockGetDataset };

beforeEach(() => {
  vi.clearAllMocks();
  (getSocrataService as ReturnType<typeof vi.fn>).mockReturnValue(mockService);
});

describe('datasetResource', () => {
  describe('handler', () => {
    it('returns full dataset metadata for a valid four-by-four ID', async () => {
      const ctx = createMockContext();
      mockGetDataset.mockResolvedValue({
        datasetId: 'kzjm-xkqj',
        domain: 'data.seattle.gov',
        name: 'Seattle 911 Incidents',
        description: 'Calls to the 911 emergency line.',
        category: 'Public Safety',
        tags: ['911', 'emergency'],
        rowCount: 200000,
        dataUpdatedAt: '2024-01-15T00:00:00.000Z',
        license: 'Public Domain',
        attribution: 'City',
        customMetadata: { Temporal: { 'Posting Frequency': 'Daily' } },
        columns: [
          { fieldName: 'incident_type', dataType: 'Text', description: 'Type of incident' },
          { fieldName: 'report_date', dataType: 'Calendar date' },
        ],
      });

      const params = datasetResource.params!.parse({
        domain: 'data.seattle.gov',
        datasetId: 'kzjm-xkqj',
      });
      const result = await datasetResource.handler(params, ctx);

      expect(result.dataset_id).toBe('kzjm-xkqj');
      expect(result.domain).toBe('data.seattle.gov');
      expect(result.name).toBe('Seattle 911 Incidents');
      expect(result.description).toBe('Calls to the 911 emergency line.');
      expect(result.category).toBe('Public Safety');
      expect(result.tags).toEqual(['911', 'emergency']);
      expect(result.row_count).toBe(200000);
      expect(result.license).toBe('Public Domain');
      expect(datasetResource.output!.parse(result)).toMatchObject({
        attribution: 'City',
        custom_metadata: { Temporal: { 'Posting Frequency': 'Daily' } },
      });
      expect(result).not.toHaveProperty('attribution_link');
      expect(Array.isArray(result.columns)).toBe(true);
      expect(result.columns).toHaveLength(2);
      expect(result.columns[0]!).toMatchObject({
        field_name: 'incident_type',
        data_type: 'Text',
        description: 'Type of incident',
      });
    });

    it.each(['not-valid', 'ab-1234'])(
      'rejects the malformed dataset ID %j at params validation, naming the four-by-four form',
      (datasetId) => {
        const parsed = datasetResource.params!.safeParse({ domain: 'data.seattle.gov', datasetId });

        expect(parsed.success).toBe(false);
        expect(parsed.error?.issues).toEqual([
          expect.objectContaining({
            path: ['datasetId'],
            message: expect.stringContaining('four-by-four'),
          }),
        ]);
      },
    );

    it('fetches an uppercase dataset ID as its lowercase form', async () => {
      const ctx = createMockContext();
      mockGetDataset.mockResolvedValue({
        datasetId: 'kzjm-xkqj',
        domain: 'data.seattle.gov',
        name: 'Seattle 911 Incidents',
        tags: [],
        columns: [],
      });

      const params = datasetResource.params!.parse({
        domain: 'data.seattle.gov',
        datasetId: 'KZJM-XKQJ',
      });
      const result = await datasetResource.handler(params, ctx);

      expect(mockGetDataset).toHaveBeenCalledWith('data.seattle.gov', 'kzjm-xkqj', ctx);
      expect(result.dataset_id).toBe('kzjm-xkqj');
    });

    it('returns whatever dataset the service returned, as socrata_get_dataset does — the not-this-dataset check lives in getDataset', async () => {
      // getDataset rejects a views answer that is not this dataset — one with no
      // four-by-four id, or an off-host one whose id differs (covered through the
      // real service in tests/tools/upstream-errors.test.ts) — so a returned
      // dataset is the requested one even with an empty name.
      const ctx = createMockContext();
      mockGetDataset.mockResolvedValue({
        datasetId: 'aaaa-1111',
        domain: 'data.example.gov',
        name: '',
        tags: [],
        columns: [],
      });

      const params = datasetResource.params!.parse({
        domain: 'data.example.gov',
        datasetId: 'aaaa-1111',
      });
      const result = await datasetResource.handler(params, ctx);

      expect(result).toMatchObject({ dataset_id: 'aaaa-1111', name: '' });
    });

    it('handles sparse upstream metadata — omits optional fields not present', async () => {
      const ctx = createMockContext();
      mockGetDataset.mockResolvedValue({
        datasetId: 'bbbb-2222',
        domain: 'data.example.gov',
        name: 'Sparse Dataset',
        tags: [],
        columns: [],
        // description, category, rowCount, dataUpdatedAt, license all absent
      });

      const params = datasetResource.params!.parse({
        domain: 'data.example.gov',
        datasetId: 'bbbb-2222',
      });
      const result = await datasetResource.handler(params, ctx);

      expect(result.dataset_id).toBe('bbbb-2222');
      expect(result.name).toBe('Sparse Dataset');
      expect(result.description).toBeUndefined();
      expect(result.category).toBeUndefined();
      expect(result.row_count).toBeUndefined();
      expect(result.row_count_source).toBeUndefined();
      expect(result.data_updated_at).toBeUndefined();
      expect(result.license).toBeUndefined();
      expect(result.columns).toHaveLength(0);
    });

    it('mirrors a derived row count and its source from the service', async () => {
      const ctx = createMockContext();
      mockGetDataset.mockResolvedValue({
        datasetId: 'ijzp-q8t2',
        domain: 'data.cityofchicago.org',
        name: 'Crimes - 2001 to Present',
        tags: [],
        rowCount: 8585919,
        rowCountSource: 'column_cached_contents',
        columns: [],
      });

      const params = datasetResource.params!.parse({
        domain: 'data.cityofchicago.org',
        datasetId: 'ijzp-q8t2',
      });
      const result = await datasetResource.handler(params, ctx);

      expect(result.row_count).toBe(8585919);
      expect(result.row_count_source).toBe('column_cached_contents');
    });

    it('maps column optional fields correctly when present', async () => {
      const ctx = createMockContext();
      mockGetDataset.mockResolvedValue({
        datasetId: 'cccc-3333',
        domain: 'data.example.gov',
        name: 'Rich Columns',
        tags: [],
        columns: [
          {
            fieldName: 'amount',
            dataType: 'Number',
            description: 'Dollar amount',
            nonNullCount: 9000,
          },
          { fieldName: 'note', dataType: 'Text' },
        ],
      });

      const params = datasetResource.params!.parse({
        domain: 'data.example.gov',
        datasetId: 'cccc-3333',
      });
      const result = await datasetResource.handler(params, ctx);

      expect(result.columns[0]!.non_null_count).toBe(9000);
      expect(result.columns[0]!.description).toBe('Dollar amount');
      expect(result.columns[1]!.non_null_count).toBeUndefined();
      expect(result.columns[1]!.description).toBeUndefined();
    });

    it('propagates service errors without swallowing them', async () => {
      const ctx = createMockContext();
      mockGetDataset.mockRejectedValue(new Error('Network timeout'));

      const params = datasetResource.params!.parse({
        domain: 'data.example.gov',
        datasetId: 'dddd-4444',
      });
      await expect(datasetResource.handler(params, ctx)).rejects.toThrow('Network timeout');
    });
  });

  describe('asset_type from the views response, through the real service (#68)', () => {
    beforeEach(async () => {
      const { SocrataService } = await vi.importActual<
        typeof import('@/services/socrata/socrata-service.js')
      >('@/services/socrata/socrata-service.js');
      (getSocrataService as ReturnType<typeof vi.fn>).mockReturnValue(new SocrataService());
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([
      ['a7mk-8suc', { assetType: 'map' }, 'map'],
      ['t6tk-mr48', { assetType: 'dataset' }, 'dataset'],
      ['t6tk-mr48', {}, undefined],
    ])('reads %s with views fields %j as asset_type %s', async (datasetId, extra, assetType) => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
        Promise.resolve(Response.json({ id: datasetId, name: 'NJ asset', columns: [], ...extra })),
      );

      const params = datasetResource.params!.parse({ domain: 'data.nj.gov', datasetId });
      const result = datasetResource.output!.parse(
        await datasetResource.handler(params, createMockContext()),
      );

      if (assetType) expect(result.asset_type).toBe(assetType);
      else expect(result).not.toHaveProperty('asset_type');
      expect(result).toMatchObject({ dataset_id: datasetId, domain: 'data.nj.gov', columns: [] });
    });

    it('describes asset_type with the shared catalog asset-type text', () => {
      expect(datasetResource.output!.shape.asset_type.description).toBe(
        AssetTypeSchema.description,
      );
    });
  });

  describe('canonical_dataset_id for an alias ID, through the real service (#70)', () => {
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
    const aliasViews = (id: string) =>
      Response.json({
        id,
        name: 'Vehicle Inspection Facility Locations',
        assetType: 'dataset',
        columns: [
          { fieldName: 'geocoded_column', dataTypeName: 'point' },
          { fieldName: 'geocoded_column_address', dataTypeName: 'text' },
        ],
      });

    it.each([
      ['names another four-by-four', 't6tk-mr48', 't6tk-mr48'],
      ['echoes the requested ID', '5it6-gc2r', undefined],
    ])('a record that %s', async (_l, id, canonical) => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(aliasViews(id)));

      const params = datasetResource.params!.parse({
        domain: 'data.nj.gov',
        datasetId: '5it6-gc2r',
      });
      const result = datasetResource.output!.parse(
        await datasetResource.handler(params, createMockContext()),
      );

      expect(result).toMatchObject({
        dataset_id: '5it6-gc2r',
        name: 'Vehicle Inspection Facility Locations',
        columns: [
          { field_name: 'geocoded_column', data_type: 'point' },
          { field_name: 'geocoded_column_address', data_type: 'text' },
        ],
      });
      if (canonical) expect(result.canonical_dataset_id).toBe(canonical);
      else expect(result).not.toHaveProperty('canonical_dataset_id');
    });
  });

  describe('view_query (#88) and url / file / external_urls (#89), through the real service', () => {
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

    it.each([
      [
        'data.cityofchicago.org',
        'n4bx-5kf6',
        {
          assetType: 'filter',
          queryString: 'SELECT `name` WHERE upper(`full_or_part_time`) = "F"',
        },
        'SELECT `name` WHERE upper(`full_or_part_time`) = "F"',
      ],
      [
        'data.wa.gov',
        'k5r7-nvip',
        {
          assetType: 'filter',
          queryString: 'SELECT `openedyear`, count(`id`) AS `id` GROUP BY `openedyear`',
        },
        'SELECT `openedyear`, count(`id`) AS `id` GROUP BY `openedyear`',
      ],
      [
        'data.sf.gov',
        'f2jc-ivnc',
        {
          assetType: 'filter',
          queryString: 'SELECT\n  `permit_number`\nWHERE `primary_address_flag` IN ("Y")',
        },
        'SELECT\n  `permit_number`\nWHERE `primary_address_flag` IN ("Y")',
      ],
      ['data.sf.gov', 'i98e-djp9', { assetType: 'filter' }, undefined],
      ['data.cityofnewyork.us', '43nn-pn8j', { assetType: 'dataset' }, undefined],
    ])(
      'exposes view_query on %s/%s matching socrata_get_dataset in one request (#88)',
      async (domain, datasetId, extra, expectedQuery) => {
        fetchSpy.mockResolvedValue(
          Response.json({ id: datasetId, name: 'View', columns: [], ...extra }),
        );

        const params = datasetResource.params!.parse({ domain, datasetId });
        const result = datasetResource.output!.parse(
          await datasetResource.handler(params, createMockContext()),
        );

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(result.url).toBe(`https://${domain}/d/${datasetId}`);
        if (expectedQuery) expect(result.view_query).toBe(expectedQuery);
        else expect(result).not.toHaveProperty('view_query');
      },
    );

    it('returns community provenance and UTC creation time from one views response', async () => {
      fetchSpy.mockResolvedValueOnce(
        Response.json({ id: 'rcm3-fn58', provenance: 'community', createdAt: 1406920259 }),
      );
      const params = datasetResource.params!.parse({
        domain: 'data.nola.gov',
        datasetId: 'rcm3-fn58',
      });
      const result = datasetResource.output!.parse(
        await datasetResource.handler(params, createMockContext()),
      );
      expect(result).toMatchObject({
        provenance: 'community',
        created_at: '2014-08-01T19:10:59.000Z',
      });
      expect(result).not.toHaveProperty('data_updated_at');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('includes attachments and row semantics from the same views response', async () => {
      fetchSpy.mockResolvedValueOnce(
        Response.json({
          id: '43nn-pn8j',
          metadata: {
            rowLabel: 'Restaurant Citations ',
            attachments: [{ assetId: 'doc', name: 'Dictionary' }, { blobId: 'old' }],
          },
          rowIdentifierColumnId: 17,
          columns: [{ id: 17, fieldName: 'citation_id' }],
        }),
      );
      const params = datasetResource.params!.parse({
        domain: 'data.cityofnewyork.us',
        datasetId: '43NN-PN8J',
      });
      const result = datasetResource.output!.parse(
        await datasetResource.handler(params, createMockContext()),
      );
      expect(result).toMatchObject({
        row_label: 'Restaurant Citations',
        row_identifier: 'citation_id',
        attachments: [
          {
            name: 'Dictionary',
            url: 'https://data.cityofnewyork.us/api/views/43nn-pn8j/files/doc',
          },
          { url: 'https://data.cityofnewyork.us/api/assets/old' },
        ],
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('exposes url, file, external_urls, and canonical alias url on the dataset resource (#89)', async () => {
      fetchSpy.mockResolvedValueOnce(
        Response.json({
          id: '7ruf-yihe',
          name: 'NYS Open Data Program Overview',
          assetType: 'file',
          blobId: '7bc69e70-7f8f-42be-9ef5-c01d3c2a56c8',
          blobFilename: 'OpenDataProgramOverview v2.0 April 2026.pdf',
          blobMimeType: 'application/pdf',
          blobFileSize: 229223,
          columns: [],
        }),
      );
      const fileRes = datasetResource.output!.parse(
        await datasetResource.handler(
          datasetResource.params!.parse({ domain: 'data.ny.gov', datasetId: '7ruf-yihe' }),
          createMockContext(),
        ),
      );
      expect(fileRes.url).toBe('https://data.ny.gov/d/7ruf-yihe');
      expect(fileRes).not.toHaveProperty('attachments');
      expect(fileRes).not.toHaveProperty('row_label');
      expect(fileRes).not.toHaveProperty('row_identifier');
      expect(fileRes.file).toEqual({
        url: 'https://data.ny.gov/api/views/7ruf-yihe/files/7bc69e70-7f8f-42be-9ef5-c01d3c2a56c8',
        name: 'OpenDataProgramOverview v2.0 April 2026.pdf',
        mime_type: 'application/pdf',
        size_bytes: 229223,
      });

      fetchSpy.mockResolvedValueOnce(
        Response.json({
          id: 'w3qt-9btr',
          name: 'Neighborhood Map Atlas Neighborhoods',
          assetType: 'federated_href',
          viewType: 'href',
          metadata: {
            accessPoints: { html: 'https://hub.example/a' },
            additionalAccessPoints: [
              { urls: { html: 'https://hub.example/a' } },
              { urls: { csv: 'https://hub.example/a.csv' } },
            ],
          },
          columns: [],
        }),
      );
      const linkRes = datasetResource.output!.parse(
        await datasetResource.handler(
          datasetResource.params!.parse({ domain: 'cos-data.seattle.gov', datasetId: 'w3qt-9btr' }),
          createMockContext(),
        ),
      );
      expect(linkRes.url).toBe('https://cos-data.seattle.gov/d/w3qt-9btr');
      expect(linkRes.external_urls).toEqual(['https://hub.example/a', 'https://hub.example/a.csv']);

      fetchSpy.mockResolvedValueOnce(
        Response.json({
          id: 't6tk-mr48',
          name: 'Vehicle Inspection Facility Locations',
          assetType: 'dataset',
          columns: [],
        }),
      );
      const aliasRes = datasetResource.output!.parse(
        await datasetResource.handler(
          datasetResource.params!.parse({ domain: 'data.nj.gov', datasetId: '5it6-gc2r' }),
          createMockContext(),
        ),
      );
      expect(aliasRes.dataset_id).toBe('5it6-gc2r');
      expect(aliasRes.canonical_dataset_id).toBe('t6tk-mr48');
      expect(aliasRes.url).toBe('https://data.nj.gov/d/t6tk-mr48');
      expect(aliasRes).not.toHaveProperty('file');
      expect(aliasRes).not.toHaveProperty('external_urls');
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    });
  });

  describe('list', () => {
    it('returns at least one example resource entry', async () => {
      const serverContext = {} as Parameters<NonNullable<typeof datasetResource.list>>[0];
      const listing = await datasetResource.list!(serverContext);
      expect(listing.resources).toBeInstanceOf(Array);
      expect(listing.resources.length).toBeGreaterThan(0);
      for (const r of listing.resources) {
        expect(r).toHaveProperty('uri');
        expect(r).toHaveProperty('name');
        expect(r.uri).toMatch(/^socrata:\/\/datasets\//);
      }
    });
  });
});
