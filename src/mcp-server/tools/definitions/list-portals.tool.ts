/**
 * @fileoverview Portal catalog listing tool for Socrata-powered government open-data portals.
 * @module mcp-server/tools/definitions/list-portals.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { getSocrataService, KNOWN_PORTAL_COUNT } from '@/services/socrata/socrata-service.js';

const PortalEntrySchema = z
  .object({
    domain: z
      .string()
      .describe('Portal domain (e.g. data.seattle.gov). Pass to socrata_find_datasets.'),
    organization: z
      .string()
      .optional()
      .describe('Organization name when available (e.g. City of Seattle).'),
    dataset_count: z
      .number()
      .nullable()
      .describe(
        'Approximate count of dataset-type assets on this portal from the Discovery API catalog (point-in-time, refreshed ~daily). 0 means the portal exposes no dataset assets to the catalog; null means the live count is temporarily unavailable.',
      ),
  })
  .describe('A single Socrata portal.');

export const listPortals = tool('socrata_list_portals', {
  title: 'List Socrata Portals',
  description: `List known Socrata-powered government open-data portals with their domain, organization name, and approximate dataset count. The catalog is a curated list of ${KNOWN_PORTAL_COUNT} well-known portals; dataset counts are fetched from the Discovery API and cached for ~24 hours. Filtering is client-side substring match on the query parameter. Unlisted portals can still be searched directly by passing their domain to socrata_find_datasets. Use this first when you do not know which portal to target, then pass the domain to socrata_find_datasets.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    query: z
      .string()
      .optional()
      .describe(
        'Keyword to filter portal names or organization names (case-insensitive substring match). Omit to list all portals.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(200)
      .default(50)
      .describe('Max portals to return (1–200). Default 50.'),
    offset: z.number().int().min(0).default(0).describe('Pagination offset. Default 0.'),
  }),
  output: z.object({
    portals: z.array(PortalEntrySchema).describe('Matching portals. Empty when no results.'),
  }),

  // Agent-facing context: total portal count and an empty-result notice.
  // Reaches structuredContent and content[] automatically — no format() entry needed.
  enrichment: {
    totalCount: z.number().describe('Total portals before pagination. 0 when empty.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Recovery hint for an empty page: no portals matched the filter, or offset passed the last portal (names the offset to page below). Absent on non-empty pages.',
      ),
  },

  // No errors contract: a count lookup that fails, or that the call's deadline
  // cuts off, degrades that portal to a null count; the curated catalog is
  // always returned.

  async handler(input, ctx) {
    ctx.log.info('Listing portals', { query: input.query, limit: input.limit });

    const svc = getSocrataService();
    let portals = await svc.listPortals(ctx);

    // Client-side filtering — the domains endpoint has no server-side text filter.
    const queryFilter = input.query?.trim() ? input.query.trim().toLowerCase() : undefined;
    if (queryFilter) {
      portals = portals.filter(
        (p) =>
          p.domain.toLowerCase().includes(queryFilter) ||
          (p.organization?.toLowerCase().includes(queryFilter) ?? false),
      );
    }

    const totalCount = portals.length;
    const page = portals.slice(input.offset, input.offset + input.limit);

    ctx.enrich.total(totalCount);

    if (page.length === 0) {
      if (totalCount > 0) {
        ctx.enrich.notice(
          `The offset ${input.offset} is past the end of the ${totalCount} ${queryFilter ? 'matching ' : ''}${totalCount === 1 ? 'portal' : 'portals'}. Page with an offset below ${totalCount}.`,
        );
      } else {
        ctx.enrich.notice(
          queryFilter
            ? `No portals matched "${escapeMarkdownInline(input.query ?? '')}". Try a broader term, omit the query to list all curated portals, or search an unlisted portal directly by passing its domain to socrata_find_datasets.`
            : 'No portals available.',
        );
      }
      return { portals: [] };
    }

    return {
      portals: page.map((p) => ({
        domain: p.domain,
        ...(p.organization ? { organization: p.organization } : {}),
        dataset_count: p.datasetCount,
      })),
    };
  },

  format: (result) => {
    const lines: string[] = [];

    if (result.portals.length === 0) {
      return [{ type: 'text', text: lines.join('\n') }];
    }

    lines.push('| Domain | Organization | Datasets (approx.) |');
    lines.push('|:-------|:-------------|:-------------------|');
    for (const p of result.portals) {
      // 0 is a real count (portal exposes no dataset assets); only null renders
      // as unavailable.
      const count = p.dataset_count != null ? p.dataset_count.toLocaleString() : 'unavailable';
      lines.push(`| ${p.domain} | ${p.organization ?? '—'} | ${count} |`);
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
