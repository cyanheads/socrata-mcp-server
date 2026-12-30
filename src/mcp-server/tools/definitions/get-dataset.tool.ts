/**
 * @fileoverview Dataset schema and metadata retrieval tool.
 * @module mcp-server/tools/definitions/get-dataset.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdown, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { DatasetIdSchema } from '@/mcp-server/dataset-id-schema.js';
import { DatasetMetadataSchema, datasetMetadata } from '@/mcp-server/dataset-metadata.js';
import { codeEcho } from '@/mcp-server/tools/code-echo.js';
import {
  escapeTableCell,
  fencedJson,
  inlineUpstream,
  upstreamBlockquote,
} from '@/mcp-server/tools/upstream-text.js';
import { getSocrataService } from '@/services/socrata/socrata-service.js';
import type { DatasetMetadata } from '@/services/socrata/types.js';

export const getDataset = tool('socrata_get_dataset', {
  title: 'Get Dataset Schema',
  description:
    "Fetch column schema, descriptions, row count, row label and identifier, attachments, licensing, attribution and portal metadata for a Socrata dataset by ID. Call before socrata_query_dataset. In WHERE, compare number with a bare literal (year=2023), text with a single-quoted string (year='2023'), and calendar_date or floating_timestamp with a single-quoted ISO date (date >= '2026-10-01').",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    domain: z
      .string()
      .optional()
      .describe(
        'Portal the dataset lives on, as a bare hostname (e.g. data.cityofnewyork.us); URL forms like https://data.cityofnewyork.us/ are accepted and reduced to the host. Pass the domain from the same socrata_find_datasets result as dataset_id. Defaults to SOCRATA_DEFAULT_DOMAIN or data.seattle.gov, which is wrong for another portal’s ID.',
      ),
    dataset_id: DatasetIdSchema.describe(
      'Four-by-four dataset ID matching pattern like kzjm-xkqj. IDs are portal-scoped: take it from socrata_find_datasets together with that result’s domain.',
    ),
  }),
  output: DatasetMetadataSchema,

  errors: [
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Valid ID format but the dataset does not exist on the domain queried — including a gateway HTTP 403 for an ID the portal does not serve.',
      recovery:
        'The ID may belong to a different portal — retry with the domain from the same socrata_find_datasets result, or search again with socrata_find_datasets; the dataset may also have been retired.',
    },
    {
      reason: 'unknown_domain',
      code: JsonRpcErrorCode.NotFound,
      when: 'The domain does not serve the Socrata API to this server: its hostname does not resolve (DNS ENOTFOUND), its API answered HTTP 404 without a Socrata error body, it redirected the request to another host that did not answer with Socrata data, or a gateway refused a dataset the Discovery catalog lists there.',
      recovery:
        'The domain is not serving the Socrata API. Check the hostname for typos and pass a bare portal hostname such as data.cityofnewyork.us, or pick one from socrata_list_portals.',
    },
    {
      reason: 'invalid_domain',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The domain is not a hostname, even after dropping a URL scheme, path, or query.',
      recovery:
        'Pass a bare portal hostname such as data.cityofnewyork.us, or pick one from socrata_list_portals.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'SODA endpoint returned 429.',
      retryable: true,
      recovery: 'Retry after a short delay. Set SOCRATA_APP_TOKEN for higher per-IP rate limits.',
    },
    {
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: 'The portal did not answer within the 50-second time limit the call shares across its requests, retries included.',
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry the same call shortly; metadata requests are usually fast, so a repeated timeout points to a degraded portal.',
    },
  ],

  async handler(input, ctx) {
    const domain = input.domain?.trim() ? input.domain.trim() : getServerConfig().defaultDomain;

    ctx.log.info('Fetching dataset metadata', { domain, datasetId: input.dataset_id });

    const svc = getSocrataService();
    let meta: DatasetMetadata;
    try {
      meta = await svc.getDataset(domain, input.dataset_id, ctx);
    } catch (err) {
      // Re-throw service failures that map to declared contract reasons via
      // ctx.fail so a recovery hint reaches the wire. A not_found whose ID the
      // Discovery catalog places on another portal names that portal instead
      // of the static hint.
      if (err instanceof McpError) {
        const data = (err.data ?? {}) as Record<string, unknown>;
        const { reason, found_on_domain: foundOn } = data;
        if (
          reason === 'not_found' ||
          reason === 'unknown_domain' ||
          reason === 'invalid_domain' ||
          reason === 'rate_limited'
        ) {
          const hint =
            reason === 'not_found' && typeof foundOn === 'string'
              ? `${input.dataset_id} is on ${foundOn} — retry with domain "${foundOn}".`
              : undefined;
          throw ctx.fail(
            reason,
            err.message,
            { ...data, ...(hint ? { recovery: { hint } } : {}) },
            { cause: err },
          );
        }
      }
      throw err;
    }

    return datasetMetadata(meta);
  },

  format: (result) => {
    const lines: string[] = [];
    // Dataset name, description, and column descriptions are upstream-controlled —
    // render the name quoted on a single line, the description as a labeled
    // blockquote, and table cells escaped for pipes, with line breaks as &#10;/&#13;.
    lines.push(`## "${escapeMarkdownInline(inlineUpstream(result.name))}"`);
    const type =
      result.asset_type != null ? ` | **Type:** ${escapeMarkdownInline(result.asset_type)}` : '';
    const canonical =
      result.canonical_dataset_id != null
        ? ` | **Canonical ID:** ${result.canonical_dataset_id}`
        : '';
    lines.push(`**ID:** ${result.dataset_id} | **Domain:** ${result.domain}${type}${canonical}`);
    if (result.url) lines.push(`**URL:** ${markdownLink('Portal page', result.url)}`);
    if (result.category) lines.push(`**Category:** ${escapeMarkdownInline(result.category)}`);
    if (result.tags.length)
      lines.push(`**Tags:** ${result.tags.map(escapeMarkdownInline).join(', ')}`);
    if (result.row_count != null) {
      const source = result.row_count_source ? ` (source: ${result.row_count_source})` : '';
      lines.push(`**Rows (approx.):** ${result.row_count.toLocaleString()}${source}`);
    }
    if (result.provenance) lines.push(`**Provenance:** ${escapeTableCell(result.provenance)}`);
    if (result.created_at) lines.push(`**Created:** ${result.created_at}`);
    if (result.data_updated_at) lines.push(`**Last updated:** ${result.data_updated_at}`);
    if (result.license) lines.push(`**License:** ${escapeMarkdownInline(result.license)}`);
    if (result.file) {
      const details = [
        ...(result.file.mime_type ? [escapeMarkdownInline(result.file.mime_type)] : []),
        ...(result.file.size_bytes != null
          ? [`${result.file.size_bytes.toLocaleString()} bytes`]
          : []),
      ];
      const suffix = details.length ? ` (${details.join(', ')})` : '';
      lines.push(
        `**File:** ${markdownLink(result.file.name ?? 'Download', result.file.url)}${suffix}`,
      );
    }
    if (result.attachments?.length) {
      lines.push('', '**Attachments:**');
      for (const { name, url } of result.attachments) {
        lines.push(`- ${markdownLink(name ?? 'Download', url)}`);
      }
    }
    if (result.external_urls?.length) {
      lines.push(
        '',
        '**External URLs:**',
        ...result.external_urls.map((u) => `- ${markdownLink(u, u)}`),
      );
    }
    if (result.view_query) {
      lines.push('', ...codeEcho('View query', result.view_query));
    }
    const { attribution, attribution_link, custom_metadata, row_label, row_identifier } = result;
    if (attribution || custom_metadata || row_label || row_identifier) {
      const metadata = { row_label, row_identifier, attribution, custom_metadata };
      lines.push('', '**Portal metadata:**', ...fencedJson(JSON.stringify(metadata, null, 2)));
    }
    if (attribution_link) {
      lines.push('', `**Portal attribution link:** ${markdownLink('Source', attribution_link)}`);
    }
    if (result.description) {
      lines.push('');
      lines.push(...upstreamBlockquote('Upstream dataset description', result.description));
    }
    lines.push('');
    lines.push(`### Columns (${result.columns.length})`);
    lines.push('');
    lines.push('| Field | Type | Description (upstream) |');
    lines.push('|:------|:-----|:-----------------------|');
    for (const col of result.columns) {
      const desc = col.description ? escapeTableCell(col.description) : '';
      const nullInfo = col.non_null_count != null ? ` (${col.non_null_count} non-null)` : '';
      lines.push(
        `| ${fieldNameCell(col.field_name)} | ${escapeTableCell(col.data_type)}${nullInfo} | ${desc} |`,
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/**
 * A column's field name as a table cell that reads back as exactly the name:
 * a code span, with `|` escaped as `\|` since a GFM row splits on pipes before
 * any span forms. A code span reads a line break back as a space, and GFM
 * parsers split `\\|` differently, so a name holding either is an escaped
 * plain cell instead. The service falls back to the display label when a
 * column has no `fieldName`, so the name can be any portal-written text.
 */
function fieldNameCell(name: string): string {
  return /[\r\n]|\\\|/.test(name)
    ? escapeTableCell(name)
    : markdown().inlineCode(name.replaceAll('|', '\\|')).build();
}
