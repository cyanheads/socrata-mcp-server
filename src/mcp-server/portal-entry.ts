/**
 * @fileoverview Portal entries shared by the listing tool and the catalog resource.
 * @module mcp-server/portal-entry
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { PortalEntry } from '@/services/socrata/types.js';

/** The catalog API exposes the place served, never the internal Discovery host. */
export const PortalEntrySchema = z
  .object({
    domain: z
      .string()
      .describe('Portal domain (e.g. data.seattle.gov). Pass to socrata_find_datasets.'),
    organization: z
      .string()
      .optional()
      .describe('Organization name when available (e.g. City of Seattle).'),
    location: z
      .string()
      .describe('Place or jurisdiction served by the portal, including common abbreviations.'),
    dataset_count: z
      .number()
      .nullable()
      .describe(
        'Approximate count of dataset-type assets on this portal from the Discovery API catalog (point-in-time, refreshed ~daily). 0 means the portal exposes no dataset assets to the catalog. A null count is temporarily unavailable.',
      ),
  })
  .describe('A single Socrata portal.');

/** Keep the tool and resource wire formats identical, including unavailable counts. */
export function portalEntry({ domain, organization, location, datasetCount }: PortalEntry) {
  return {
    domain,
    ...(organization ? { organization } : {}),
    location,
    dataset_count: datasetCount,
  };
}
