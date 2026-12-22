import { GcpCoreError, redactText } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { GcpHttpClient } from '../../auth/http';
import { collect, paginateTokens } from '../../helpers/paginate';
import type { ServiceState, ServiceUsageClient, ServiceUsageOperation } from '../serviceUsage';
import { pathSegment } from './util';

const BASE = 'https://serviceusage.googleapis.com/v1';
const TARGET = 'serviceusage';

interface Operation {
  name?: string;
  done?: boolean;
  error?: { code?: number; message?: string };
}

/**
 * Service Usage API v1 over the shared HTTP client (https://docs.cloud.google.com/service-usage/docs/reference/rest):
 * `services.list` (`filter=state:ENABLED`), `services.get`, `services.enable`, `services.disable`, and
 * `operations.get` to wait for the long-running operation (polled every `pollMs`, at most `maxPolls` times; a still
 * running operation is returned with `done: false`). Writes are wrapped by `createGcpCoreService` in `shadowWrite()`.
 */
export function createGoogleServiceUsageClient(options: {
  http: GcpHttpClient;
  pollMs?: number;
  maxPolls?: number;
  sleep?: (ms: number) => Promise<void>;
}): ServiceUsageClient {
  const { http } = options;
  const pollMs = options.pollMs ?? 2000;
  const maxPolls = options.maxPolls ?? 30;
  const sleep = options.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));

  const finish = (op: Operation): ServiceUsageOperation => {
    if (op.error) {
      throw new GcpCoreError('UPSTREAM_ERROR', `Service Usage operation failed: ${redactText(op.error.message ?? 'unknown error')}`, {
        operation: op.name,
        code: op.error.code,
      });
    }
    return { name: op.name ?? '', done: op.done === true };
  };

  // https://docs.cloud.google.com/service-usage/docs/reference/rest/v1/operations/get
  const wait = async (first: Operation): Promise<ServiceUsageOperation> => {
    let op = first;
    for (let i = 0; !op.done && op.name && i < maxPolls; i++) {
      await sleep(pollMs);
      op = await http.request<Operation>({ url: `${BASE}/${op.name}`, target: TARGET, operation: 'operations.get' });
    }
    return finish(op);
  };

  const serviceUrl = (projectId: string, service: string) =>
    `${BASE}/projects/${pathSegment(projectId, 'projectId')}/services/${pathSegment(service, 'service')}`;

  return {
    // https://docs.cloud.google.com/service-usage/docs/reference/rest/v1/services/list
    async listEnabledServices(projectId) {
      const url = `${BASE}/projects/${pathSegment(projectId, 'projectId')}/services`;
      const items = await collect(
        paginateTokens<{ name?: string; config?: { name?: string } }>(async pageToken => {
          const r = await http.request<{ services?: Array<{ name?: string; config?: { name?: string } }>; nextPageToken?: string }>({
            url,
            query: { filter: 'state:ENABLED', pageSize: 200, pageToken },
            target: TARGET,
            operation: 'services.list',
          });
          return { items: r.services, nextPageToken: r.nextPageToken };
        }),
      );
      return items
        .map(s => s.config?.name ?? s.name?.split('/').pop())
        .filter((s): s is string => !!s)
        .sort();
    },

    // https://docs.cloud.google.com/service-usage/docs/reference/rest/v1/services/get
    async getServiceState(projectId, service) {
      const r = await http.request<{ state?: ServiceState }>({ url: serviceUrl(projectId, service), target: TARGET, operation: 'services.get' });
      return r.state ?? 'STATE_UNSPECIFIED';
    },

    // https://docs.cloud.google.com/service-usage/docs/reference/rest/v1/services/enable
    async enableService(projectId, service) {
      const op = await http.request<Operation>({
        method: 'POST',
        url: `${serviceUrl(projectId, service)}:enable`,
        body: {},
        target: TARGET,
        operation: 'services.enable',
      });
      return wait(op);
    },

    // https://docs.cloud.google.com/service-usage/docs/reference/rest/v1/services/disable
    async disableService(projectId, service, flags = {}) {
      const body: Record<string, unknown> = {};
      if (flags.disableDependentServices !== undefined) body.disableDependentServices = flags.disableDependentServices;
      if (flags.checkIfServiceHasUsage !== undefined) body.checkIfServiceHasUsage = flags.checkIfServiceHasUsage;
      const op = await http.request<Operation>({
        method: 'POST',
        url: `${serviceUrl(projectId, service)}:disable`,
        body,
        target: TARGET,
        operation: 'services.disable',
      });
      return wait(op);
    },
  };
}
