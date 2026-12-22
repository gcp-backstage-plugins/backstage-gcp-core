/** State of a service on a project (https://docs.cloud.google.com/service-usage/docs/reference/rest/v1/services#State). */
export type ServiceState = 'ENABLED' | 'DISABLED' | 'STATE_UNSPECIFIED';

/** Long-running operation returned by an enable or disable call. */
export interface ServiceUsageOperation {
  /** Long-running operation name, `done` when finished. */
  name: string;
  done: boolean;
  error?: string;
}

/**
 * Service Usage API v1 (https://docs.cloud.google.com/service-usage/docs/reference/rest). Services are named like
 * `bigquery.googleapis.com`. `GcpCoreService.clients` wraps the writes in `shadowWrite()`.
 */
export interface ServiceUsageClient {
  /** Enabled services of the project (`services.list` with `filter=state:ENABLED`). */
  listEnabledServices(projectId: string): Promise<string[]>;
  getServiceState(projectId: string, service: string): Promise<ServiceState>;
  /** `services.enable`. */
  enableService(projectId: string, service: string): Promise<ServiceUsageOperation>;
  /** `services.disable` with its documented flags `disableDependentServices` and `checkIfServiceHasUsage`. */
  disableService(
    projectId: string,
    service: string,
    options?: { disableDependentServices?: boolean; checkIfServiceHasUsage?: 'SKIP' | 'CHECK' },
  ): Promise<ServiceUsageOperation>;
}

/** In-memory twin: `enabled` maps project id → enabled services. Operations complete at once. */
export function createSimulatedServiceUsageClient(enabled: Record<string, string[]> = {}) {
  const state = new Map(Object.entries(enabled).map(([p, s]) => [p, new Set(s)]));
  let op = 0;
  const done = (): ServiceUsageOperation => ({ name: `operations/simulated-${++op}`, done: true });
  const client: ServiceUsageClient & { state: typeof state } = {
    state,
    async listEnabledServices(projectId) {
      return [...(state.get(projectId) ?? [])].sort();
    },
    async getServiceState(projectId, service) {
      return state.get(projectId)?.has(service) ? 'ENABLED' : 'DISABLED';
    },
    async enableService(projectId, service) {
      if (!state.has(projectId)) state.set(projectId, new Set());
      state.get(projectId)!.add(service);
      return done();
    },
    async disableService(projectId, service) {
      state.get(projectId)?.delete(service);
      return done();
    },
  };
  return client;
}
