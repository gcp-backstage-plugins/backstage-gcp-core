import { ApiRef, createApiRef, DiscoveryApi, FetchApi } from '@backstage/core-plugin-api';
import {
  GCP_CORE_PLUGIN_ID,
  myProjectsResponseSchema,
  ProjectAccessLevel,
  ScopedGcpProject,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';

/** Client of the optional gcp-core backend (`/api/gcp-core/v1`). */
export interface GcpCoreApi {
  getMyProjects(minLevel?: ProjectAccessLevel): Promise<ScopedGcpProject[]>;
}

/**
 * Frontend API reference of the gcp-core REST client. The type is written out: inferred, the declarations would name
 * `@backstage/frontend-plugin-api`, which this package does not declare.
 */
export const gcpCoreApiRef: ApiRef<GcpCoreApi> = createApiRef<GcpCoreApi>({ id: 'plugin.gcp-core.api' });

/** REST client of the `gcp-core` backend plugin, through discovery and the authenticated fetch. */
export class GcpCoreClient implements GcpCoreApi {
  constructor(private readonly deps: { discoveryApi: DiscoveryApi; fetchApi: FetchApi }) {}

  async getMyProjects(minLevel: ProjectAccessLevel = 'read'): Promise<ScopedGcpProject[]> {
    const base = await this.deps.discoveryApi.getBaseUrl(GCP_CORE_PLUGIN_ID);
    const res = await this.deps.fetchApi.fetch(`${base}/v1/projects/mine?minLevel=${encodeURIComponent(minLevel)}`);
    if (!res.ok) throw new Error(`gcp-core: HTTP ${res.status}`);
    return myProjectsResponseSchema.parse(await res.json()).items;
  }
}
