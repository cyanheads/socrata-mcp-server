/**
 * @fileoverview Shared output of socrata_get_dataset and the dataset URI.
 * @module mcp-server/dataset-metadata
 */

import { z } from '@cyanheads/mcp-ts-core';
import { isRecord } from '@cyanheads/mcp-ts-core/utils';
import { AssetTypeSchema } from '@/mcp-server/asset-type-schema.js';
import type { DatasetMetadata } from '@/services/socrata/types.js';

type CustomMetadata = NonNullable<DatasetMetadata['customMetadata']>;

/** Zod records discard constructor and __proto__. Validate without rebuilding either map. */
function isCustomMetadata(value: unknown): value is CustomMetadata {
  return (
    isRecord(value) &&
    Object.values(value).every(
      (group) =>
        isRecord(group) && Object.values(group).every((field) => typeof field === 'string'),
    )
  );
}

/** Both clients get the requested ID and the same portal fields, including on sparse views. */
export const DatasetMetadataSchema = z.object({
  dataset_id: z
    .string()
    .describe('Four-by-four dataset ID, as requested. Query the dataset with this ID.'),
  canonical_dataset_id: z
    .string()
    .optional()
    .describe(
      "The portal record's own ID, present only when the requested ID is an alias for it. The columns describe the requested ID's rows, which can differ from this ID's.",
    ),
  domain: z.string().describe('Portal domain hosting this dataset.'),
  url: z
    .string()
    .optional()
    .describe('Canonical portal page URL for this asset (https://<domain>/d/<canonical_id>).'),
  name: z.string().describe('Dataset display name.'),
  asset_type: AssetTypeSchema,
  provenance: z
    .string()
    .optional()
    .describe('Origin reported by the portal, such as official or community.'),
  created_at: z.string().optional().describe('ISO 8601 asset creation time in UTC when available.'),
  file: z
    .object({
      url: z.string().describe('Direct download URL for the hosted file asset.'),
      name: z.string().optional().describe('Original filename when available.'),
      mime_type: z.string().optional().describe('MIME type when available.'),
      size_bytes: z.number().optional().describe('File size in bytes when available.'),
    })
    .optional()
    .describe('Direct file download metadata when the asset is a hosted file. Absent otherwise.'),
  attachments: z
    .array(
      z
        .object({
          url: z.string().describe('Direct download URL for this attachment.'),
          name: z.string().optional().describe('Portal label or filename when available.'),
        })
        .describe('A supporting document attached to this asset.'),
    )
    .optional()
    .describe('Data dictionaries and other attachments in portal order, separate from file.'),
  external_urls: z
    .array(z.string())
    .optional()
    .describe(
      'Deduplicated external HTTP(S) target URLs for link assets (href, federated_href), collected from portal access points. Absent on non-link assets or when none are valid.',
    ),
  view_query: z
    .string()
    .optional()
    .describe(
      'Saved SoQL query defining this view (from the portal views record queryString), copied verbatim when exposed. Absent when none is exposed.',
    ),
  description: z.string().optional().describe('Dataset description when available.'),
  category: z.string().optional().describe('Domain category when available.'),
  tags: z.array(z.string()).describe('Associated tags.'),
  row_label: z
    .string()
    .optional()
    .describe('What one row represents according to the publisher, excluding the default “Row”.'),
  row_identifier: z
    .string()
    .optional()
    .describe('API field name of the column the publisher designated as the row identifier.'),
  row_count: z
    .number()
    .optional()
    .describe('Approximate row count when available. See row_count_source for provenance.'),
  row_count_source: z
    .enum(['top_level_cached_contents', 'column_cached_contents'])
    .optional()
    .describe(
      "How row_count was obtained: 'top_level_cached_contents' — reported directly by the portal's views metadata; 'column_cached_contents' — derived as the maximum per-column cached count when the top-level value is absent. Absent when row_count is absent.",
    ),
  data_updated_at: z
    .string()
    .optional()
    .describe('ISO 8601 timestamp of last data update when available.'),
  license: z.string().optional().describe('License name when available.'),
  attribution: z.string().optional().describe('Publisher attribution as supplied by the portal.'),
  attribution_link: z.string().optional().describe('Portal-provided attribution link.'),
  custom_metadata: z
    .unknown()
    .refine(isCustomMetadata)
    .optional()
    .meta({
      type: 'object',
      additionalProperties: { type: 'object', additionalProperties: { type: 'string' } },
      description:
        'Portal metadata by group and field label. Look here for coverage, refresh frequency and suggested citations.',
    }),
  columns: z
    .array(
      z
        .object({
          field_name: z.string().describe('Column field name as used in SoQL queries.'),
          data_type: z
            .string()
            .describe(
              "Socrata type. Compare number with a bare literal, text with a single-quoted string, and calendar_date or floating_timestamp with a single-quoted ISO date (e.g. '2026-10-01').",
            ),
          description: z.string().optional().describe('Column description when available.'),
          non_null_count: z
            .number()
            .optional()
            .describe('Non-null row count for this column when available.'),
        })
        .describe('A single column in the dataset schema.'),
    )
    .describe(
      'Column schema. Computed region columns (:@computed_region_*) are excluded to reduce noise.',
    ),
});

/** Project a views record onto the MCP wire format. */
export function datasetMetadata(meta: DatasetMetadata) {
  return {
    dataset_id: meta.datasetId,
    ...(meta.canonicalDatasetId ? { canonical_dataset_id: meta.canonicalDatasetId } : {}),
    domain: meta.domain,
    ...(meta.url ? { url: meta.url } : {}),
    name: meta.name,
    ...(meta.assetType ? { asset_type: meta.assetType } : {}),
    ...(meta.provenance ? { provenance: meta.provenance } : {}),
    ...(meta.createdAt ? { created_at: meta.createdAt } : {}),
    ...(meta.file
      ? {
          file: {
            url: meta.file.url,
            ...(meta.file.name ? { name: meta.file.name } : {}),
            ...(meta.file.mimeType ? { mime_type: meta.file.mimeType } : {}),
            ...(meta.file.sizeBytes != null ? { size_bytes: meta.file.sizeBytes } : {}),
          },
        }
      : {}),
    ...(meta.attachments?.length ? { attachments: meta.attachments } : {}),
    ...(meta.externalUrls?.length ? { external_urls: meta.externalUrls } : {}),
    ...(meta.viewQuery ? { view_query: meta.viewQuery } : {}),
    ...(meta.description ? { description: meta.description } : {}),
    ...(meta.category ? { category: meta.category } : {}),
    tags: meta.tags,
    ...(meta.rowLabel ? { row_label: meta.rowLabel } : {}),
    ...(meta.rowIdentifier ? { row_identifier: meta.rowIdentifier } : {}),
    ...(meta.rowCount != null ? { row_count: meta.rowCount } : {}),
    ...(meta.rowCountSource ? { row_count_source: meta.rowCountSource } : {}),
    ...(meta.dataUpdatedAt ? { data_updated_at: meta.dataUpdatedAt } : {}),
    ...(meta.license ? { license: meta.license } : {}),
    ...(meta.attribution ? { attribution: meta.attribution } : {}),
    ...(meta.attributionLink ? { attribution_link: meta.attributionLink } : {}),
    ...(meta.customMetadata ? { custom_metadata: meta.customMetadata } : {}),
    columns: meta.columns.map((c) => ({
      field_name: c.fieldName,
      data_type: c.dataType,
      ...(c.description ? { description: c.description } : {}),
      ...(c.nonNullCount != null ? { non_null_count: c.nonNullCount } : {}),
    })),
  };
}
