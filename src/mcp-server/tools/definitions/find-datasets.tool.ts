/**
 * @fileoverview Cross-portal dataset discovery tool using the Socrata Discovery API.
 * @module mcp-server/tools/definitions/find-datasets.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { AssetTypeSchema } from '@/mcp-server/asset-type-schema.js';
import { cappedLimit } from '@/mcp-server/tools/capped-limit.js';
import {
  escapeTableCell,
  inlineUpstream,
  upstreamBlockquote,
} from '@/mcp-server/tools/upstream-text.js';
import { getSocrataService } from '@/services/socrata/socrata-service.js';

/** Results one call returns, bounding the response size. */
const FIND_LIMIT_CAP = 100;

/**
 * Discovery serves only the first 10,000 matches of a search: a request whose
 * `offset + limit` passes it answers HTTP 400, and `resultSetSize` stops
 * counting there. It is also the hard ceiling on `limit` while clamping is on.
 */
const DISCOVERY_RESULT_WINDOW = 10_000;

/**
 * The notice for a page served below the requested `limit`: by the per-call
 * cap, where paging continues at `nextOffset`, and/or by the result window,
 * past which no page exists, so the search must narrow instead.
 */
function limitNotice(
  requested: number,
  served: number,
  nextOffset: number,
  windowEnd: boolean,
): string {
  const causes = [
    ...(requested > FIND_LIMIT_CAP ? [`the per-call cap is ${FIND_LIMIT_CAP}`] : []),
    ...(windowEnd ? ['this page ends at match 10,000'] : []),
  ];
  const head = `The requested limit ${requested} was served as ${served}: ${causes.join(', and ')}.`;
  return windowEnd
    ? `${head} The Discovery catalog serves only the first 10,000 matches of a search, so no later page exists; narrow the search with domain, query, or only, or with categories or tags alongside domain, to reach the rest.`
    : `${head} Continue with offset ${nextOffset}.`;
}

/** The entries of a multi-value filter that are not blank; undefined when none remain. */
function nonBlank(values: string[] | undefined): string[] | undefined {
  const kept = values?.filter((v) => v.trim());
  return kept?.length ? kept : undefined;
}

const DatasetResultSchema = z
  .object({
    dataset_id: z
      .string()
      .describe(
        'Four-by-four dataset ID (e.g. kzjm-xkqj). Pass to socrata_get_dataset or socrata_query_dataset.',
      ),
    domain: z.string().describe('Portal domain hosting this dataset (e.g. data.seattle.gov).'),
    url: z
      .string()
      .optional()
      .describe('Portal page URL for this asset from Discovery permalink when valid HTTP(S).'),
    name: z.string().describe('Dataset display name.'),
    asset_type: AssetTypeSchema,
    provenance: z
      .string()
      .optional()
      .describe('Origin reported by the catalog, such as official or community.'),
    parent_dataset_ids: z
      .array(z.string())
      .optional()
      .describe(
        'IDs, on the same domain, of the assets this one is built from (Discovery parent_fxf): the table a filter, map, chart, or calendar reads, or every asset a story embeds, charts and maps included. Not every parent is public. Absent when the catalog lists none.',
      ),
    description: z.string().optional().describe('Dataset description when available.'),
    description_may_be_truncated: z
      .boolean()
      .optional()
      .describe(
        'True for a 3,999- or 4,000-character Discovery description. The catalog may have cut the text at 4,000 characters and dropped a trailing space. Call socrata_get_dataset for the full text. Absent otherwise.',
      ),
    category: z.string().optional().describe('Domain category when available.'),
    tags: z.array(z.string()).describe('Associated tags.'),
    column_names: z
      .array(z.string())
      .describe(
        'API field names — the identifiers SoQL takes in select/where/group/order (e.g. cuisine_description), not display labels. Computed-region system columns are dropped; empty when the catalog lists no field names. A catalog-listed subcolumn can be missing from the row endpoint, which drops it from a select without an error; confirm columns with socrata_get_dataset. No type info — call socrata_get_dataset for the typed schema.',
      ),
    license: z.string().optional().describe('Dataset license when available.'),
    created_at: z.string().optional().describe('ISO 8601 asset creation time when available.'),
    data_updated_at: z
      .string()
      .optional()
      .describe('ISO 8601 timestamp of last data update when available.'),
    view_count: z.number().optional().describe('Total page views when available.'),
  })
  .describe('A single matching dataset.');

export const findDatasets = tool('socrata_find_datasets', {
  title: 'Find Socrata Datasets',
  description:
    'Search Socrata government open-data portals. Without domain, searches official assets in the US Discovery catalog by default. Set provenance: "any" to include community assets. Pass domain to search a specific US or European portal (e.g. opendata.rdw.nl, www.dati.lombardia.it). Returns dataset IDs, names, domains, provenance, creation and update times, and column_names (SoQL field names). Use socrata_get_dataset for column types before writing queries.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    query: z
      .string()
      .optional()
      .describe(
        'Full-text search across dataset names and descriptions. Omit to browse without filtering.',
      ),
    domain: z
      .string()
      .optional()
      .describe(
        'Scope search to a single portal by bare hostname (e.g. data.seattle.gov, opendata.rdw.nl); URL forms like https://data.seattle.gov/ are accepted and reduced to the host. Omit to search the US Discovery catalog; pass domain to discover datasets on European Socrata portals. Required with categories or tags.',
      ),
    provenance: z
      .enum(['official', 'community', 'any'])
      .optional()
      .describe(
        'Filter assets by origin before pagination. Defaults to official without domain and any with domain.',
      ),
    categories: z
      .array(z.string())
      .optional()
      .describe(
        'Filter by the portal\'s own categories (e.g. ["Public Safety", "Transportation"]). Requires domain: each portal assigns its own categories. Multiple values are ORed: a dataset in any listed category matches. Across portals, search with query instead.',
      ),
    tags: z
      .array(z.string())
      .optional()
      .describe(
        'Filter by the portal\'s own tags (e.g. ["covid19", "permits"]). Requires domain: each portal assigns its own tags. Multiple values are ORed: a dataset carrying any listed tag matches. Across portals, search with query instead.',
      ),
    only: z
      .enum(['datasets', 'maps', 'files', 'calendars', 'stories'])
      .optional()
      .describe(
        'Filter by asset type. Omit to include all types. Usually "datasets" is what you want.',
      ),
    order: z
      .enum(['relevance', 'page_views_total', 'created_at', 'updated_at'])
      .optional()
      .describe(
        'Sort order. Defaults to relevance. Use updated_at to surface recently-refreshed datasets.',
      ),
    limit: cappedLimit({
      cap: FIND_LIMIT_CAP,
      ceiling: DISCOVERY_RESULT_WINDOW,
      defaultValue: 10,
      describe: (clamped) =>
        clamped
          ? 'Number of results to return (1–10,000). One call returns at most 100 results: a larger limit is served as 100, with a notice naming the offset that continues. Default 10.'
          : 'Number of results to return (1–100). Default 10.',
    }),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Pagination offset. Default 0. Must be below 10,000: the Discovery catalog serves only the first 10,000 matches of a search.',
      ),
  }),
  output: z.object({
    results: z.array(DatasetResultSchema).describe('Matching datasets. Empty when no results.'),
  }),

  // Agent-facing context: the query as sent, total match count, and the page notice.
  // Reaches structuredContent and content[] automatically — no format() entry needed.
  enrichment: {
    totalCount: z
      .number()
      .describe(
        'Total matches before pagination. 0 when empty. Discovery counts no further than 10,000: when totalCountCapped is true, 10,000 is a lower bound.',
      ),
    totalCountCapped: z
      .boolean()
      .optional()
      .describe(
        "True when totalCount reached Discovery's 10,000-match count ceiling, so more datasets may match than totalCount says. Absent otherwise.",
      ),
    effectiveQuery: z.string().optional().describe('Search query applied, for reference.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance on default official-only searches, page limits, offsets past the last match, or empty results. For unmatched category names this may include portal-wide category counts across all filters and provenances.',
      ),
  },

  errors: [
    {
      reason: 'domain_required',
      code: JsonRpcErrorCode.ValidationError,
      when: "categories or tags was sent without domain: both match one portal's own vocabulary, and without domain the catalog matches them against a Socrata-wide taxonomy that portal results do not report.",
      recovery:
        'Pass domain to filter one portal by its own categories and tags, or drop categories and tags and use query for a keyword search across the US Discovery catalog.',
    },
    {
      reason: 'result_window_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: 'offset is 10,000 or more: the Discovery catalog serves only the first 10,000 matches of a search.',
      recovery:
        'Narrow the search with domain, query, or only, or with categories or tags alongside domain, so the matches you need fall within the first 10,000, then page with an offset below 10,000.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Discovery API returned 429.',
      retryable: true,
      recovery: 'Retry after a short delay. Set SOCRATA_APP_TOKEN for higher per-IP rate limits.',
    },
    {
      reason: 'unknown_domain',
      code: JsonRpcErrorCode.NotFound,
      when: 'Neither the US nor European Discovery catalog indexes the domain ("Domain not found").',
      recovery:
        'The domain is not a Socrata portal the catalog knows. Pass a bare portal hostname such as data.cityofnewyork.us, pick one from socrata_list_portals, or omit domain to search the US Discovery catalog, with query in place of any categories or tags, which need domain.',
    },
    {
      reason: 'invalid_domain',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The domain is not a hostname, even after dropping a URL scheme, path, or query.',
      recovery:
        'Pass a bare portal hostname such as data.cityofnewyork.us, or pick one from socrata_list_portals.',
    },
    {
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: 'The Discovery API did not answer within the 50-second time limit the call shares across its requests, retries included.',
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry with a narrower search: set domain, add categories or tags alongside domain, or use a more specific query.',
    },
  ],

  async handler(input, ctx) {
    ctx.log.info('Finding datasets', {
      query: input.query,
      domain: input.domain,
      limit: input.limit,
      offset: input.offset,
    });

    const query = input.query?.trim() ? input.query : undefined;
    const domain = input.domain?.trim() ? input.domain : undefined;
    // A blank entry filters nothing (Discovery ignores an empty `tags=`), so it
    // reads as unset, as a blank query or domain does.
    const categories = nonBlank(input.categories);
    const tags = nonBlank(input.tags);
    // Discovery matches categories and tags against the portal's own vocabulary
    // only under search_context, which needs a domain; without one it reads a
    // Socrata-wide taxonomy the results never report.
    if (!domain && (categories || tags)) {
      const named = categories && tags ? 'categories and tags' : categories ? 'categories' : 'tags';
      throw ctx.fail(
        'domain_required',
        `${named} need domain: categories and tags match one portal's own vocabulary, and without domain the catalog matches them against a different, Socrata-wide taxonomy.`,
      );
    }
    if (input.offset >= DISCOVERY_RESULT_WINDOW) {
      throw ctx.fail(
        'result_window_exceeded',
        `offset ${input.offset} is past the Discovery result window: the catalog serves only the first 10,000 matches of a search.`,
        { offset: input.offset },
      );
    }
    // One effective limit: the per-call cap and the matches left in the window.
    const limit = Math.min(input.limit, FIND_LIMIT_CAP, DISCOVERY_RESULT_WINDOW - input.offset);
    const windowEnd = input.offset + limit === DISCOVERY_RESULT_WINDOW;

    const svc = getSocrataService();
    let found: Awaited<ReturnType<typeof svc.findDatasets>>;
    try {
      found = await svc.findDatasets(
        {
          ...(query ? { query } : {}),
          ...(domain ? { domain } : {}),
          ...(input.provenance ? { provenance: input.provenance } : {}),
          ...(categories ? { categories } : {}),
          ...(tags ? { tags } : {}),
          ...(input.only ? { only: input.only } : {}),
          ...(input.order ? { order: input.order } : {}),
          limit,
          offset: input.offset,
        },
        ctx,
      );
    } catch (err) {
      // Re-throw service failures that map to declared contract reasons via
      // ctx.fail so the contract recovery hint reaches the wire.
      if (err instanceof McpError) {
        const data = (err.data ?? {}) as Record<string, unknown>;
        const { reason } = data;
        if (
          reason === 'rate_limited' ||
          reason === 'unknown_domain' ||
          reason === 'invalid_domain'
        ) {
          throw ctx.fail(reason, err.message, data, { cause: err });
        }
      }
      throw err;
    }
    const { results, totalCount } = found;
    const totalCountCapped = totalCount >= DISCOVERY_RESULT_WINDOW;

    ctx.enrich.total(totalCount);
    if (totalCountCapped) ctx.enrich({ totalCountCapped: true });
    if (query) ctx.enrich.echo(query);

    // Sentences of the page's one notice, joined once below.
    const notices: string[] = [];
    // A cut limit is named only when it withheld matches: past the window when
    // this page ends there, otherwise on a later page.
    const withheld = windowEnd ? totalCountCapped : input.offset + results.length < totalCount;
    if (limit < input.limit && withheld) {
      notices.push(limitNotice(input.limit, limit, input.offset + results.length, windowEnd));
    }
    if (results.length === 0 && input.offset > 0 && totalCount > 0) {
      notices.push(
        `The offset ${input.offset} is past the end of the ${totalCount} matching ${totalCount === 1 ? 'dataset' : 'datasets'}. Page with an offset below ${totalCount}.`,
      );
    } else if (results.length === 0) {
      const filtersApplied: string[] = [];
      if (query) filtersApplied.push(`query="${query}"`);
      if (domain) filtersApplied.push(`domain=${domain}`);
      if (input.provenance && input.provenance !== 'any')
        filtersApplied.push(`provenance=${input.provenance}`);
      if (categories) filtersApplied.push(`categories=${categories.join(',')}`);
      if (tags) filtersApplied.push(`tags=${tags.join(',')}`);
      // Only levers this call can pull: category and tag filters ride with a
      // domain, so dropping the domain drops them too.
      const filtered = Boolean(categories || tags);
      const levers = ['Try broader search terms'];
      if (filtered) levers.push('remove category/tag filters');
      if (domain)
        levers.push(
          `omit domain${filtered ? ' and those filters' : ''} to search the US Discovery catalog`,
        );
      const advice =
        levers.length === 1 ? levers[0] : `${levers.slice(0, -1).join(', ')}, or ${levers.at(-1)}`;

      const euNote = domain
        ? ''
        : ' Unscoped searches cover the US catalog only; pass domain to search a European portal.';

      notices.push(
        `No datasets matched${filtersApplied.length ? ` with ${escapeMarkdownInline(filtersApplied.join(', '))}` : ''}. ${advice}.${euNote}`,
      );
      if (found.portalCategories) {
        const counts = found.portalCategories.map(
          ({ domain_category, count }) =>
            `${domain_category === '' ? '""' : escapeTableCell(domain_category)} (${count})`,
        );
        notices.push(
          `Discovery returned these portal-wide categories and counts across all filters and provenances: ${counts.join(', ')}.`,
        );
      }
    }
    if (!domain && !input.provenance) {
      notices.push(
        'Unscoped searches default to official assets. Set provenance: "any" to include community assets.',
      );
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      results: results.map((r) => ({
        dataset_id: r.datasetId,
        domain: r.domain,
        ...(r.url ? { url: r.url } : {}),
        name: r.name,
        ...(r.assetType ? { asset_type: r.assetType } : {}),
        ...(r.provenance ? { provenance: r.provenance } : {}),
        ...(r.parentDatasetIds ? { parent_dataset_ids: r.parentDatasetIds } : {}),
        ...(r.description ? { description: r.description } : {}),
        ...(r.descriptionMayBeTruncated ? { description_may_be_truncated: true } : {}),
        ...(r.category ? { category: r.category } : {}),
        tags: r.tags,
        column_names: r.columnNames,
        ...(r.license ? { license: r.license } : {}),
        ...(r.createdAt ? { created_at: r.createdAt } : {}),
        ...(r.dataUpdatedAt ? { data_updated_at: r.dataUpdatedAt } : {}),
        ...(r.viewCount != null ? { view_count: r.viewCount } : {}),
      })),
    };
  },

  format: (result) => {
    const lines: string[] = [];

    if (result.results.length === 0) {
      return [{ type: 'text', text: lines.join('\n') }];
    }

    lines.push(`\n**${result.results.length} datasets found**\n`);

    for (const ds of result.results) {
      // Dataset names and descriptions are upstream-controlled — render names
      // quoted on a single line and descriptions as labeled blockquotes.
      lines.push(`### "${escapeMarkdownInline(inlineUpstream(ds.name))}"`);
      const type =
        ds.asset_type != null ? ` | **Type:** ${escapeMarkdownInline(ds.asset_type)}` : '';
      lines.push(`**ID:** ${ds.dataset_id} | **Domain:** ${ds.domain}${type}`);
      if (ds.provenance != null) lines.push(`**Provenance:** ${escapeTableCell(ds.provenance)}`);
      // Every parent structuredContent carries — a story lists up to 21.
      if (ds.parent_dataset_ids != null) {
        lines.push(`**Built on:** ${ds.parent_dataset_ids.join(', ')}`);
      }
      if (ds.url != null) lines.push(`**URL:** ${markdownLink('Portal page', ds.url)}`);
      if (ds.category != null) lines.push(`**Category:** ${escapeMarkdownInline(ds.category)}`);
      if (ds.tags.length) lines.push(`**Tags:** ${ds.tags.map(escapeMarkdownInline).join(', ')}`);
      if (ds.description != null) {
        // Trailing blank line seals the blockquote — without it a following
        // metadata line would be a lazy continuation of the quote.
        lines.push(...upstreamBlockquote('Upstream dataset description', ds.description), '');
      }
      if (ds.description_may_be_truncated) {
        lines.push(
          "**Note:** Description may be truncated at the Discovery catalog's 4,000-character limit; call socrata_get_dataset for the full text.",
        );
      }
      if (ds.column_names.length) {
        // Render the full column list structuredContent carries — a render-only
        // slice here would drop names content[]-reading clients can't recover.
        lines.push(
          `**Columns (field names):** ${ds.column_names.map(escapeMarkdownInline).join(', ')}`,
        );
      }
      if (ds.created_at != null) lines.push(`**Created:** ${ds.created_at}`);
      if (ds.data_updated_at != null) lines.push(`**Last updated:** ${ds.data_updated_at}`);
      if (ds.view_count != null) lines.push(`**Views:** ${ds.view_count}`);
      if (ds.license != null) lines.push(`**License:** ${escapeMarkdownInline(ds.license)}`);
      lines.push('');
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
