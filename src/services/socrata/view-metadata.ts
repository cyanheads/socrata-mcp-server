/**
 * @fileoverview Normalize one validated Socrata views record for the tool and resource.
 * @module services/socrata/view-metadata
 */

import { isRecord } from '@cyanheads/mcp-ts-core/utils';
import {
  COMPUTED_REGION_PREFIX,
  type DatasetColumn,
  type DatasetFile,
  type DatasetMetadata,
  type RowCountSource,
} from './types.js';
import { nonBlankString, toFiniteNumber, validHttpUrl } from './upstream-values.js';

/** Dot segments navigate away from the file endpoint. Lone surrogates cannot be URI-encoded. */
function fileSegment(value: unknown): string | undefined {
  const id = nonBlankString(value)?.trim();
  if (!id || id === '.' || id === '..' || !id.isWellFormed()) return;
  return encodeURIComponent(id);
}

/** An attachment's blobId uses the legacy endpoint, unlike the view's own blobId. */
function viewAttachments(
  host: string,
  filesUrl: string,
  entries: unknown,
): DatasetMetadata['attachments'] {
  if (!Array.isArray(entries)) return;
  const attachments: NonNullable<DatasetMetadata['attachments']> = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const asset = fileSegment(entry.assetId);
    const id = asset ?? fileSegment(entry.blobId);
    if (!id) continue;
    const url = asset ? `${filesUrl}/${id}` : `https://${host}/api/assets/${id}`;
    const name = nonBlankString(entry.name) ?? nonBlankString(entry.filename);
    attachments.push(name ? { url, name } : { url });
  }
  return attachments.length ? attachments : undefined;
}

/** Direct file download metadata from a views record when `blobId` is nonblank. */
function datasetFile(filesUrl: string, raw: Record<string, unknown>): DatasetFile | undefined {
  const blobId = fileSegment(raw.blobId);
  if (!blobId) return;
  const url = `${filesUrl}/${blobId}`;
  const name = nonBlankString(raw.blobFilename);
  const mimeType = nonBlankString(raw.blobMimeType);
  const rawSize = toFiniteNumber(raw.blobFileSize);
  const sizeBytes = rawSize !== undefined && rawSize >= 0 ? rawSize : undefined;
  return {
    url,
    ...(name ? { name } : {}),
    ...(mimeType ? { mimeType } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  };
}

/**
 * Collect deduplicated HTTP(S) external URLs for a link asset (`href` /
 * `federated_href`), reading `metadata.accessPoints` followed by each
 * `metadata.additionalAccessPoints[].urls` map in first-seen order.
 */
function externalUrls(metadata: Record<string, unknown>): string[] | undefined {
  const seen = new Set<string>();
  const collect = (map: unknown) => {
    if (!isRecord(map)) return;
    for (const value of Object.values(map)) {
      const url = validHttpUrl(value);
      if (url) seen.add(url);
    }
  };
  if (Object.hasOwn(metadata, 'accessPoints')) collect(metadata.accessPoints);
  if (
    Object.hasOwn(metadata, 'additionalAccessPoints') &&
    Array.isArray(metadata.additionalAccessPoints)
  ) {
    for (const entry of metadata.additionalAccessPoints) {
      if (isRecord(entry) && Object.hasOwn(entry, 'urls')) collect(entry.urls);
    }
  }
  return seen.size > 0 ? [...seen] : undefined;
}

/** Portal labels are identifiers. New York publishes both "See Also" and "See Also ". */
function customFields(rawGroups: unknown): DatasetMetadata['customMetadata'] {
  if (!isRecord(rawGroups)) return;
  const groups: Record<string, Record<string, string>> = Object.create(null);
  for (const [group, fields] of Object.entries(rawGroups)) {
    if (!isRecord(fields)) continue;
    const entries: Record<string, string> = Object.create(null);
    for (const [label, raw] of Object.entries(fields)) {
      const value = nonBlankString(raw);
      if (value) entries[label] = value;
    }
    if (Object.keys(entries).length) groups[group] = entries;
  }
  return Object.keys(groups).length ? groups : undefined;
}

/**
 * Resolve a dataset's row count from views-API metadata. Prefers the top-level
 * `cachedContents` fields; when those are absent (common on live portals),
 * derives the count as the maximum per-column `cachedContents.count` — upstream
 * reports `count = non_null + null` per column, so the max column count is the
 * closest available proxy for total rows.
 */
function deriveRowCount(
  raw: Record<string, unknown>,
  rawColumns: Record<string, unknown>[],
): { rowCount?: number; rowCountSource?: RowCountSource } {
  const top = isRecord(raw.cachedContents) ? raw.cachedContents : undefined;
  const direct = toFiniteNumber(top?.total_rows) ?? toFiniteNumber(top?.rows_reviewed);
  if (direct != null) {
    return { rowCount: direct, rowCountSource: 'top_level_cached_contents' };
  }

  let max: number | undefined;
  for (const c of rawColumns) {
    if (!isRecord(c.cachedContents)) continue;
    const count = toFiniteNumber(c.cachedContents.count);
    if (count != null && (max == null || count > max)) max = count;
  }
  return max != null ? { rowCount: max, rowCountSource: 'column_cached_contents' } : {};
}

/** Socrata geo/spatial column type names (dataTypeName or renderTypeName). */
const GEO_TYPES = new Set([
  'location',
  'point',
  'polygon',
  'line',
  'multipoint',
  'multiline',
  'multipolygon',
  'geo_entity',
  'geometry',
]);

/** Views timestamps are Unix seconds. Invalid dates must not discard an otherwise usable record. */
function viewsTimestamp(value: unknown): string | undefined {
  if (typeof value === 'string' && !/^[+-]?\d+(?:\.\d+)?$/u.test(value.trim())) return;
  const seconds = toFiniteNumber(value);
  if (seconds === undefined) return;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

/** Preserve the requested dataset ID when a portal answers with its canonical record. */
export function viewMetadata(
  host: string,
  datasetId: string,
  raw: Record<string, unknown>,
): DatasetMetadata {
  const rawColumns = Array.isArray(raw.columns) ? raw.columns.filter(isRecord) : [];
  const metadata = isRecord(raw.metadata) ? raw.metadata : undefined;
  const label = nonBlankString(metadata?.rowLabel)?.trim();
  const identifierId = raw.rowIdentifierColumnId;
  const columns: DatasetColumn[] = [];
  let rowIdentifier: string | undefined;
  for (const col of rawColumns) {
    const fieldName = String(col.fieldName ?? col.name ?? '');
    const dataType = String(col.dataTypeName ?? col.renderTypeName ?? 'text');
    if (fieldName.startsWith(COMPUTED_REGION_PREFIX)) continue;
    if (!fieldName && !GEO_TYPES.has(dataType.toLowerCase())) continue;
    // Only the API name can identify rows, never the display or geo fallback.
    if (
      identifierId === col.id &&
      (Number.isSafeInteger(identifierId) || nonBlankString(identifierId))
    ) {
      rowIdentifier = nonBlankString(col.fieldName);
    }
    const cached = isRecord(col.cachedContents) ? col.cachedContents : undefined;
    const nonNullCount = toFiniteNumber(cached?.non_null);
    columns.push({
      fieldName: fieldName || dataType,
      dataType,
      ...(col.description ? { description: String(col.description) } : {}),
      ...(nonNullCount != null ? { nonNullCount } : {}),
    });
  }

  const canonicalId = String(raw.id);
  const assetType = nonBlankString(raw.assetType);
  const provenance = nonBlankString(raw.provenance);
  const createdAt = viewsTimestamp(raw.createdAt);
  const dataUpdatedAt = viewsTimestamp(raw.rowsUpdatedAt);
  const attribution = nonBlankString(raw.attribution);
  const attributionLink = nonBlankString(raw.attributionLink);
  const customMetadata = customFields(metadata?.custom_fields);
  const viewQuery = nonBlankString(raw.queryString);
  const pageUrl = validHttpUrl(`https://${host}/d/${encodeURIComponent(canonicalId)}`);
  const filesUrl = `https://${host}/api/views/${encodeURIComponent(canonicalId)}/files`;
  const file = datasetFile(filesUrl, raw);
  const attachments = viewAttachments(host, filesUrl, metadata?.attachments);
  const isLinkAsset =
    assetType === 'href' || assetType === 'federated_href' || raw.viewType === 'href';
  const links = isLinkAsset && metadata ? externalUrls(metadata) : undefined;

  return {
    datasetId,
    ...(canonicalId !== datasetId ? { canonicalDatasetId: canonicalId } : {}),
    domain: host,
    ...(pageUrl ? { url: pageUrl } : {}),
    name: String(raw.name ?? ''),
    ...(attribution ? { attribution } : {}),
    ...(attributionLink ? { attributionLink } : {}),
    ...(customMetadata ? { customMetadata } : {}),
    ...(assetType ? { assetType } : {}),
    ...(file ? { file } : {}),
    ...(attachments ? { attachments } : {}),
    ...(label && label.toLowerCase() !== 'row' ? { rowLabel: label } : {}),
    ...(rowIdentifier ? { rowIdentifier } : {}),
    ...(links ? { externalUrls: links } : {}),
    ...(viewQuery ? { viewQuery } : {}),
    ...(raw.description ? { description: String(raw.description) } : {}),
    ...(raw.category ? { category: String(raw.category) } : {}),
    tags: Array.isArray(raw.tags) ? (raw.tags as string[]) : [],
    ...(provenance ? { provenance } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(dataUpdatedAt ? { dataUpdatedAt } : {}),
    ...(raw.license
      ? { license: String((raw.license as Record<string, unknown>).name ?? raw.license) }
      : {}),
    ...deriveRowCount(raw, rawColumns),
    columns,
  };
}
