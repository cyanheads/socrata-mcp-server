/**
 * @fileoverview Domain types for the Socrata SODA API and Discovery API.
 * @module services/socrata/types
 */

/** Prefix of Socrata's system computed-region columns — geospatial join artifacts. */
export const COMPUTED_REGION_PREFIX = ':@computed_region_';

/** A column from the dataset schema (views API). */
export type DatasetColumn = {
  fieldName: string;
  dataType: string;
  description?: string;
  nonNullCount?: number;
};

/**
 * Provenance of a dataset's row count. `top_level_cached_contents` — reported
 * directly by the views API's top-level `cachedContents`; `column_cached_contents` —
 * derived as the maximum per-column `cachedContents.count` when the top-level
 * value is absent.
 */
export type RowCountSource = 'top_level_cached_contents' | 'column_cached_contents';

/** Hosted file download metadata from the views API (`blobId` present). */
export type DatasetFile = {
  url: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
};

/** Full dataset metadata from the views API. */
export type DatasetMetadata = {
  /** The ID requested, whose `/resource` endpoint the columns describe. */
  datasetId: string;
  /** The views record's own `id`, present only when it differs from `datasetId` (an alias ID). */
  canonicalDatasetId?: string;
  domain: string;
  /** Canonical portal page URL (`https://<domain>/d/<canonical_id>`). */
  url?: string;
  name: string;
  /** Catalog asset type from the views API `assetType` (`dataset`, `filter`, `map`, …). */
  assetType?: string;
  /** Hosted file download metadata when the views record exposes a `blobId`. */
  file?: DatasetFile;
  /** Supporting documents in portal order, independent of the asset's own file. */
  attachments?: { url: string; name?: string }[];
  /** Deduplicated external HTTP(S) URLs on link assets (`href`, `federated_href`). */
  externalUrls?: string[];
  /** Saved SoQL defining a filtered view, copied verbatim from views `queryString`. */
  viewQuery?: string;
  description?: string;
  category?: string;
  tags: string[];
  /** Publisher's description of one row, excluding the default label. */
  rowLabel?: string;
  /** API name of the column the publisher declared as the row identifier. */
  rowIdentifier?: string;
  rowCount?: number;
  rowCountSource?: RowCountSource;
  provenance?: string;
  createdAt?: string;
  dataUpdatedAt?: string;
  license?: string;
  attribution?: string;
  attributionLink?: string;
  customMetadata?: Record<string, Record<string, string>>;
  columns: DatasetColumn[];
};

/** A single discovery result from the Discovery API. */
export type DiscoveryResult = {
  datasetId: string;
  domain: string;
  /** Portal page URL from Discovery `permalink` when valid HTTP(S). */
  url?: string;
  name: string;
  /** Catalog asset type from Discovery `resource.type` (`dataset`, `filter`, `map`, …). */
  assetType?: string;
  /** IDs of the assets this one is built from, from Discovery `resource.parent_fxf`, in its order. */
  parentDatasetIds?: string[];
  description?: string;
  /** Discovery can drop a trailing space at its 4,000-character cut. */
  descriptionMayBeTruncated?: boolean;
  provenance?: string;
  createdAt?: string;
  category?: string;
  tags: string[];
  /** SoQL field names from Discovery `columns_field_name`, `:@computed_region_*` dropped. */
  columnNames: string[];
  license?: string;
  dataUpdatedAt?: string;
  viewCount?: number;
};

/**
 * A known Socrata portal with its live dataset count. `datasetCount` is the
 * Discovery API's count of dataset-type assets — approximate and point-in-time
 * (TTL-cached); `0` means the portal genuinely exposes no dataset assets to the
 * catalog, `null` means the live count is temporarily unavailable.
 */
export type PortalEntry = {
  domain: string;
  organization?: string;
  location: string;
  datasetCount: number | null;
};

/** Options for the Discovery API search. */
export type FindDatasetsOptions = {
  query?: string;
  domain?: string;
  provenance?: 'official' | 'community' | 'any';
  categories?: string[];
  tags?: string[];
  only?: 'datasets' | 'maps' | 'files' | 'calendars' | 'stories';
  order?: 'relevance' | 'page_views_total' | 'created_at' | 'updated_at';
  limit?: number;
  offset?: number;
};

/** Options for SoQL query execution. */
export type QueryDatasetOptions = {
  domain: string;
  datasetId: string;
  search?: string;
  select?: string;
  where?: string;
  group?: string;
  having?: string;
  order?: string;
  limit?: number;
  offset?: number;
};

/** Maximum inline page size and the wider SODA read size for stalled queries. */
export const QUERY_LIMIT_CAP = 5_000;

/** Result of a SoQL query. */
export type QueryResult = {
  rows: Record<string, unknown>[];
  rowCount: number;
  /** Portal hostname queried, normalized from the caller's domain. */
  domain: string;
  /**
   * Matching rows (groups or distinct values where applicable), from a short
   * wider read or a best-effort recount of a full or overshot page.
   */
  totalCount?: number;
  assembledQuery: string;
  /** Page width from X-SODA2-Fields, including duplicate and all-null columns even without types. */
  fieldCount?: number;
  /**
   * SODA type of each returned field (`number`, `text`, `floating_timestamp`,
   * `boolean`, geo types, …), keyed by field name in header order — from the
   * response's `X-SODA2-Fields` / `X-SODA2-Types` headers, so aliases and
   * aggregates (`count(*) as n` → `number`) are included. Absent when either
   * header is missing or they do not pair up.
   */
  fieldTypes?: ReadonlyMap<string, string>;
};

/**
 * Structured SODA API error shape. The error-code key varies by upstream
 * subsystem: the SoQL compiler emits `code` (e.g. `query.compiler.malformed`),
 * the query coordinator emits `errorCode` (e.g. `query.soql.no-such-column`).
 * Not every error body has this shape — a SODA 404 can carry only
 * `{ error: true, message }`, and Discovery answers `{ error: "<message>" }` —
 * so this type gates only the 400/403 branches; status alone classifies the rest.
 */
export type SodaError = {
  code?: string;
  errorCode?: string;
  message: string;
  data?: Record<string, unknown>;
};

/** Regex pattern for valid Socrata four-by-four dataset IDs. */
export const DATASET_ID_PATTERN = /^[a-z0-9]{4}-[a-z0-9]{4}$/;
