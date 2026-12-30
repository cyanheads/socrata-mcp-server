/**
 * @fileoverview Normalize a Discovery catalog record without fetching the underlying view.
 * @module services/socrata/discovery-result
 */

import { z } from '@cyanheads/mcp-ts-core';
import { isRecord } from '@cyanheads/mcp-ts-core/utils';
import { COMPUTED_REGION_PREFIX, DATASET_ID_PATTERN, type DiscoveryResult } from './types.js';
import { nonBlankString, validHttpUrl } from './upstream-values.js';

const creationTime = z.iso.datetime({ offset: true });

/** Keep four-by-four IDs in catalog order for both search results and ID recovery. */
export function catalogParentIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return;
  const ids = value.filter((v): v is string => typeof v === 'string' && DATASET_ID_PATTERN.test(v));
  return ids.length > 0 ? ids : undefined;
}

/** Creation belongs to the asset, independently of publication and row updates. */
export function discoveryResult(raw: unknown): DiscoveryResult {
  const item = isRecord(raw) ? raw : {};
  const resource = isRecord(item.resource) ? item.resource : {};
  const classification = isRecord(item.classification) ? item.classification : {};
  const metadata = isRecord(item.metadata) ? item.metadata : {};
  const permalink = validHttpUrl(item.permalink);
  const assetType = nonBlankString(resource.type);
  const provenance = nonBlankString(resource.provenance);
  const createdAt = creationTime.safeParse(resource.createdAt).data;
  const parentDatasetIds = catalogParentIds(resource.parent_fxf);
  // Discovery sometimes removes a space at the cut. Measure before formatting.
  const descriptionMayBeTruncated =
    typeof resource.description === 'string' &&
    (resource.description.length === 3999 || resource.description.length === 4000);
  return {
    datasetId: String(resource.id ?? ''),
    domain: String(metadata.domain ?? ''),
    ...(permalink ? { url: permalink } : {}),
    name: String(resource.name ?? ''),
    ...(assetType ? { assetType } : {}),
    ...(provenance ? { provenance } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(parentDatasetIds ? { parentDatasetIds } : {}),
    ...(resource.description ? { description: String(resource.description) } : {}),
    ...(descriptionMayBeTruncated ? { descriptionMayBeTruncated: true } : {}),
    ...(classification.domain_category ? { category: String(classification.domain_category) } : {}),
    tags: Array.isArray(classification.domain_tags) ? classification.domain_tags : [],
    // Only columns_field_name holds SoQL identifiers. The display labels in columns_name don't work.
    columnNames: Array.isArray(resource.columns_field_name)
      ? resource.columns_field_name.filter(
          (f): f is string =>
            typeof f === 'string' && f !== '' && !f.startsWith(COMPUTED_REGION_PREFIX),
        )
      : [],
    ...(resource.license ? { license: String(resource.license) } : {}),
    ...(resource.data_updated_at ? { dataUpdatedAt: String(resource.data_updated_at) } : {}),
    ...(isRecord(resource.page_views) && 'page_views_total' in resource.page_views
      ? { viewCount: Number(resource.page_views.page_views_total) }
      : {}),
  };
}
