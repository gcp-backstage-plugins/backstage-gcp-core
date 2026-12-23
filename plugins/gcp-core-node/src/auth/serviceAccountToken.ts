import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { GcpHttpClient } from './http';
import type { GcpAuth } from './types';

/**
 * Credentials of `serviceAccount` for `scopes`, minted by the IAM Service Account Credentials API
 * (https://docs.cloud.google.com/iam/docs/reference/credentials/rest/v1/projects.serviceAccounts/generateAccessToken):
 * for a runtime whose own ADC token cannot carry a Workspace scope. `http` carries the runtime's credentials, which
 * need `roles/iam.serviceAccountTokenCreator` on the account. Cached until 60 s before `expireTime`.
 */
export function createServiceAccountAuth(options: { http: GcpHttpClient; serviceAccount: string; scopes: string[]; now?: () => number }): GcpAuth {
  const now = options.now ?? Date.now;
  let cached: { token: string; expires: number } | undefined;
  let inflight: Promise<string> | undefined;
  const load = async () => {
    const res = await options.http.request<{ accessToken?: unknown; expireTime?: unknown }>({
      method: 'POST',
      url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(options.serviceAccount)}:generateAccessToken`,
      body: { scope: options.scopes },
      // Minting a token again is harmless.
      retry: true,
      target: 'iamcredentials',
      operation: 'generateAccessToken',
    });
    const expires = typeof res.expireTime === 'string' ? Date.parse(res.expireTime) : NaN;
    if (typeof res.accessToken !== 'string' || !res.accessToken || Number.isNaN(expires)) {
      throw new GcpCoreError('UPSTREAM_ERROR', 'iamcredentials generateAccessToken: no access token');
    }
    cached = { token: res.accessToken, expires: expires - 60_000 };
    return res.accessToken;
  };
  const getAccessToken = async () => {
    if (cached && cached.expires > now()) return cached.token;
    inflight ??= load().finally(() => {
      inflight = undefined;
    });
    return inflight;
  };
  return {
    mode: 'service-account',
    getAccessToken,
    async getRequestHeaders() {
      return { authorization: `Bearer ${await getAccessToken()}` };
    },
  };
}
