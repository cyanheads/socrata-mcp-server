/**
 * @fileoverview Portals list resource — stable URI for clients that support resources.
 * Returns known Socrata portals with organization, location and dataset count.
 * @module mcp-server/resources/definitions/portals.resource
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { extractCursor, paginateArray } from '@cyanheads/mcp-ts-core/utils';
import { PortalEntrySchema, portalEntry } from '@/mcp-server/portal-entry.js';
import { KNOWN_PORTAL_COUNT } from '@/services/socrata/known-portals.js';
import { getSocrataService } from '@/services/socrata/socrata-service.js';

export const portalsResource = resource('socrata://portals', {
  name: 'socrata-portals',
  title: 'Socrata Portal Catalog',
  description: `Read the full curated list of ${KNOWN_PORTAL_COUNT} well-known portals with organization, location and approximate dataset count. Discovery counts are cached for ~24 hours (null when temporarily unavailable). For filtered pages use socrata_list_portals. Unlisted portals can also be searched directly by domain in socrata_find_datasets.`,
  mimeType: 'application/json',
  params: z.object({
    cursor: z.string().optional().describe('Opaque pagination cursor. Omit for first page.'),
  }),
  output: z.object({
    portals: z.array(PortalEntrySchema).describe('Portal entries in this page.'),
    total_count: z.number().describe('Total portal entries before pagination.'),
    next_cursor: z.string().optional().describe('Opaque cursor for the next page, when present.'),
  }),

  async handler(params, ctx) {
    ctx.log.debug('Fetching portals resource');
    const svc = getSocrataService();
    const portals = await svc.listPortals(ctx);

    const cursor = extractCursor(params.cursor ? { cursor: params.cursor } : {});
    // A static resources/read URI has no cursor slot. Serve the catalog in one read.
    const page = paginateArray(portals, cursor, KNOWN_PORTAL_COUNT, 200, ctx);

    return {
      portals: page.items.map(portalEntry),
      total_count: portals.length,
      ...(page.nextCursor ? { next_cursor: page.nextCursor } : {}),
    };
  },

  list: () => ({
    resources: [
      {
        uri: 'socrata://portals',
        name: 'Socrata Portal Catalog',
        mimeType: 'application/json',
      },
    ],
  }),
});
