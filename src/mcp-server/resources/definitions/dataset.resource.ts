/**
 * @fileoverview Dataset metadata resource — addressable by stable URI for clients that support resources.
 * Same payload as socrata_get_dataset tool.
 * @module mcp-server/resources/definitions/dataset.resource
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { DatasetIdSchema } from '@/mcp-server/dataset-id-schema.js';
import { DatasetMetadataSchema, datasetMetadata } from '@/mcp-server/dataset-metadata.js';
import { getSocrataService } from '@/services/socrata/socrata-service.js';

export const datasetResource = resource('socrata://datasets/{domain}/{datasetId}', {
  name: 'socrata-dataset',
  title: 'Socrata Dataset Metadata',
  description:
    'Fetch full metadata and column schema for a Socrata dataset by stable URI. Same payload as socrata_get_dataset. The portal supplies the name, descriptions, row label and identifier, attachments, attribution and custom metadata. URI format: socrata://datasets/{domain}/{datasetId} (e.g. socrata://datasets/data.seattle.gov/kzjm-xkqj).',
  mimeType: 'application/json',
  params: z.object({
    domain: z
      .string()
      .describe(
        'Portal the dataset lives on, as a bare hostname (e.g. data.seattle.gov); case is normalized.',
      ),
    datasetId: DatasetIdSchema.describe(
      'Four-by-four dataset ID (e.g. kzjm-xkqj). IDs are portal-scoped: take it from socrata_find_datasets together with that result’s domain.',
    ),
  }),
  output: DatasetMetadataSchema,

  async handler(params, ctx) {
    ctx.log.debug('Fetching dataset resource', {
      domain: params.domain,
      datasetId: params.datasetId,
    });

    const svc = getSocrataService();
    // getDataset decides which views answers are this dataset (an alias ID's
    // same-host record included), so the resource and socrata_get_dataset
    // classify the same responses alike.
    const meta = await svc.getDataset(params.domain, params.datasetId, ctx);

    return datasetMetadata(meta);
  },

  list: () => ({
    resources: [
      {
        uri: 'socrata://datasets/data.seattle.gov/kzjm-xkqj',
        name: 'Seattle 911 Incidents (example)',
        mimeType: 'application/json',
      },
    ],
  }),
});
