/**
 * @fileoverview Tests for the portals resource.
 * @module tests/mcp-server/resources/definitions/portals.resource.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { encodeCursor } from '@cyanheads/mcp-ts-core/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { portalsResource } from '@/mcp-server/resources/definitions/portals.resource.js';

vi.mock('@/services/socrata/socrata-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/socrata/socrata-service.js')>()),
  getSocrataService: vi.fn(),
}));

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
    organization: 'City and County of San Francisco',
    location: 'San Francisco (SF), California (CA), United States',
    datasetCount: 400,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  (getSocrataService as ReturnType<typeof vi.fn>).mockReturnValue(mockService);
  mockListPortals.mockResolvedValue(samplePortals);
});

describe('portalsResource', () => {
  describe('handler', () => {
    it('returns the first page of portals without a cursor', async () => {
      const ctx = createMockContext();
      const params = portalsResource.params!.parse({});
      const result = await portalsResource.handler(params, ctx);

      expect(result.portals).toBeInstanceOf(Array);
      expect(result.portals.length).toBeGreaterThan(0);
      expect(result.total_count).toBe(3);
      expect(result.portals[0]).toMatchObject({
        location: 'Seattle, Washington (WA), United States',
      });
      for (const p of result.portals) {
        expect(p).toHaveProperty('domain');
        expect(p).toHaveProperty('dataset_count');
      }
    });

    it('maps organization when present and omits it when absent', async () => {
      mockListPortals.mockResolvedValue([
        { domain: 'data.example.gov', organization: 'Example Agency', datasetCount: 10 },
        { domain: 'data.other.gov', datasetCount: 5 }, // no organization
      ]);
      const ctx = createMockContext();
      const params = portalsResource.params!.parse({});
      const result = await portalsResource.handler(params, ctx);

      expect(result.portals[0]!.organization).toBe('Example Agency');
      expect(result.portals[1]!.organization).toBeUndefined();
    });

    it('passes through zero and null dataset counts untouched', async () => {
      mockListPortals.mockResolvedValue([
        { domain: 'data.seattle.gov', organization: 'City of Seattle', datasetCount: 0 },
        { domain: 'data.gov', datasetCount: null }, // count temporarily unavailable
      ]);
      const ctx = createMockContext();
      const params = portalsResource.params!.parse({});
      const result = await portalsResource.handler(params, ctx);

      expect(result.portals[0]!.dataset_count).toBe(0);
      expect(result.portals[1]!.dataset_count).toBeNull();
    });

    it('handles an empty portal list from the service', async () => {
      mockListPortals.mockResolvedValue([]);
      const ctx = createMockContext();
      const params = portalsResource.params!.parse({});
      const result = await portalsResource.handler(params, ctx);

      expect(result.portals).toHaveLength(0);
      expect(result.total_count).toBe(0);
    });

    it('returns every curated portal from the static URI without a cursor', async () => {
      const rows = Array.from({ length: 61 }, (_, i) => ({
        domain: `data.portal${i}.gov`,
        location: 'United States',
        datasetCount: null,
      }));
      mockListPortals.mockResolvedValue(rows);
      const result = await portalsResource.handler({}, createMockContext());
      expect(result.portals.map((p) => p.domain)).toEqual(rows.map((p) => p.domain));
      expect(result.next_cursor).toBeUndefined();
    });

    it('includes next_cursor when there are more pages', async () => {
      // Populate more than 50 entries to trigger pagination.
      const manyPortals = Array.from({ length: 60 }, (_, i) => ({
        domain: `data.city${i}.gov`,
        organization: `City ${i}`,
        datasetCount: i * 10,
      }));
      mockListPortals.mockResolvedValue(manyPortals);

      const ctx = createMockContext();
      const params = portalsResource.params!.parse({
        cursor: encodeCursor({ offset: 0, limit: 50 }),
      });
      const result = await portalsResource.handler(params, ctx);

      expect(result.portals).toHaveLength(50);
      expect(result.total_count).toBe(60);
      expect(result.next_cursor).toBeDefined();
    });

    it('accepts a cursor param without throwing (pagination round-trip)', async () => {
      // Provide enough portals to fill a page so a cursor is produced.
      const manyPortals = Array.from({ length: 60 }, (_, i) => ({
        domain: `data.city${i}.gov`,
        organization: `City ${i}`,
        datasetCount: 100,
      }));
      mockListPortals.mockResolvedValue(manyPortals);

      const ctx = createMockContext();

      // First page — capture cursor.
      const firstPage = await portalsResource.handler(
        { cursor: encodeCursor({ offset: 0, limit: 50 }) },
        ctx,
      );
      const cursor = firstPage.next_cursor;
      expect(cursor).toBeDefined();

      // Second page via cursor.
      const secondPage = await portalsResource.handler(
        portalsResource.params!.parse({ cursor }),
        ctx,
      );
      expect(secondPage.portals).toBeInstanceOf(Array);
      expect(secondPage.total_count).toBe(60);
    });

    it('propagates service errors', async () => {
      mockListPortals.mockRejectedValue(new Error('Discovery API unreachable'));
      const ctx = createMockContext();
      const params = portalsResource.params!.parse({});
      await expect(portalsResource.handler(params, ctx)).rejects.toThrow(
        'Discovery API unreachable',
      );
    });
  });

  describe('list', () => {
    it('returns a resource listing with at least one entry', async () => {
      const serverContext = {} as Parameters<NonNullable<typeof portalsResource.list>>[0];
      const listing = await portalsResource.list!(serverContext);
      expect(listing.resources).toBeInstanceOf(Array);
      expect(listing.resources.length).toBeGreaterThan(0);
      for (const r of listing.resources) {
        expect(r).toHaveProperty('uri');
        expect(r).toHaveProperty('name');
      }
    });
  });

  // Reproducing tests for #91 dynamic portal count, direct-domain guidance, and 61-portal cursor round-trip.
  describe('curated count and 61-portal pagination (#91)', () => {
    it('describes the dynamic curated count (61) and direct domain search in socrata_find_datasets', () => {
      expect(portalsResource.description).toContain('curated list of 61 well-known portals');
      expect(portalsResource.description).toMatch(
        /unlisted portals.*domain.*socrata_find_datasets/i,
      );
    });

    it('pages 61 portals into 50 on page 1 with next_cursor and 11 on page 2 with no next_cursor', async () => {
      const sixtyOne = Array.from({ length: 61 }, (_, i) => ({
        domain: `data.portal${i}.gov`,
        organization: `Portal ${i}`,
        datasetCount: i + 1,
      }));
      mockListPortals.mockResolvedValue(sixtyOne);
      const ctx = createMockContext();

      const page1 = await portalsResource.handler(
        { cursor: encodeCursor({ offset: 0, limit: 50 }) },
        ctx,
      );
      expect(page1.total_count).toBe(61);
      expect(page1.portals).toHaveLength(50);
      expect(page1.next_cursor).toBeDefined();

      const page2 = await portalsResource.handler(
        portalsResource.params!.parse({ cursor: page1.next_cursor }),
        ctx,
      );
      expect(page2.total_count).toBe(61);
      expect(page2.portals).toHaveLength(11);
      expect(page2.portals[0]?.domain).toBe('data.portal50.gov');
      expect(page2.portals[10]?.domain).toBe('data.portal60.gov');
      expect(page2.next_cursor).toBeUndefined();
    });
  });
});
