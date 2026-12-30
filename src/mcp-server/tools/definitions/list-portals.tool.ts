/**
 * @fileoverview Portal catalog listing tool for Socrata-powered government open-data portals.
 * @module mcp-server/tools/definitions/list-portals.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { PortalEntrySchema, portalEntry } from '@/mcp-server/portal-entry.js';
import { KNOWN_PORTAL_COUNT } from '@/services/socrata/known-portals.js';
import { getSocrataService } from '@/services/socrata/socrata-service.js';
import type { PortalEntry } from '@/services/socrata/types.js';

function fold(text: string): string {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
}

/** Prefer a complete organization name to incidental matches across jurisdictions. */
function matchingPortals(portals: PortalEntry[], query: string): PortalEntry[] {
  const phrase = fold(query).replace(/\bunited states of america\b/gu, 'united states');
  if (!phrase) return [];
  const parts = phrase.match(/[^\s,]+/gu) ?? [query];
  const terms = new Set(
    parts.map((part) => {
      // Strip periods in initialisms, never in domain fragments.
      const word = /^(?:[a-z]\.)+[a-z]?$/u.test(part) ? part.replaceAll('.', '') : part;
      return word === 'us' || word === 'usa' ? 'united states' : word;
    }),
  );
  const keywords = [...terms];
  const nameWords = keywords.filter((word) => word !== 'of');
  const preferred: PortalEntry[] = [];
  const matches: PortalEntry[] = [];
  let named = false;
  for (const portal of portals) {
    const organization = fold(portal.organization ?? '');
    const domain = fold(portal.domain);
    const fields = [domain, organization];
    if (portal.location) fields.push(fold(portal.location));
    const words = new Set(fields.flatMap((field) => field.match(/[\p{L}\p{N}]+/gu) ?? []));
    // A place code should not match part of "Hawaii", nor "state" the country name.
    const literal =
      !terms.has('united states') && (organization.includes(phrase) || domain.includes(phrase));
    if (
      !literal &&
      !keywords.every((term) =>
        term.length === 2 || term === 'state' || term === 'city' || term === 'county'
          ? words.has(term)
          : fields.some((field) => field.includes(term)),
      )
    )
      continue;
    matches.push(portal);
    // "New York City" means the City of New York. Keep existing phrase matches as well.
    const name = new Set(organization.split(/\s+/u).filter((word) => word !== 'of'));
    const exact =
      name.size > 1 && name.size === nameWords.length && nameWords.every((word) => name.has(word));
    if (exact) named = true;
    if (exact || literal) preferred.push(portal);
  }
  return named ? preferred : matches;
}

/** Search the curated catalog before paging. */
export const listPortals = tool('socrata_list_portals', {
  title: 'List Socrata Portals',
  description: `List known Socrata-powered government open-data portals by domain, organization and location. The catalog is a curated list of ${KNOWN_PORTAL_COUNT} well-known portals with approximate dataset counts from Discovery cached for ~24 hours. Use this first to find a portal, then pass its domain to socrata_find_datasets. Unlisted portals can still be searched directly by passing their domain to socrata_find_datasets.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    query: z
      .string()
      .optional()
      .describe(
        'Match words in any order across domain, organization and location, ignoring case and accents (e.g. NYC, Chicago Illinois or Italy). Prefers complete organization names. Use whole abbreviations such as WA or U.S. and substrings such as transport. Omit for all curated portals.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(200)
      .default(KNOWN_PORTAL_COUNT)
      .describe(
        `Max portals to return (1–200). Defaults to the full curated list (${KNOWN_PORTAL_COUNT}).`,
      ),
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

    const queryFilter = input.query?.trim();
    if (queryFilter) portals = matchingPortals(portals, queryFilter);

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
      portals: page.map(portalEntry),
    };
  },

  format: (result) => {
    const lines: string[] = [];

    if (result.portals.length === 0) {
      return [{ type: 'text', text: lines.join('\n') }];
    }

    lines.push('| Domain | Organization | Datasets (approx.) | Location |');
    lines.push('|:-------|:-------------|:-------------------|:---------|');
    for (const p of result.portals) {
      // 0 is a real count (portal exposes no dataset assets); only null renders
      // as unavailable.
      const count = p.dataset_count != null ? p.dataset_count.toLocaleString() : 'unavailable';
      lines.push(`| ${p.domain} | ${p.organization ?? '—'} | ${count} | ${p.location} |`);
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
