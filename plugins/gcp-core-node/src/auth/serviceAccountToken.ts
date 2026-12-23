import { GcpCoreError, isValidEmail, normalizeEmail } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { GcpHttpClient } from './http';
import type { GcpAuth } from './types';

/**
 * Credentials of `serviceAccount` for `scopes`, minted by the IAM Service Account Credentials API
 * (https://docs.cloud.google.com/iam/docs/reference/credentials/rest/v1/projects.serviceAccounts/generateAccessToken):
 * for a runtime whose own ADC token cannot carry a Workspace scope. `http` carries the runtime's credentials, which
 * need `roles/iam.serviceAccountTokenCreator` on the account. Cached until 60 s before `expireTime`. A failure to mint
 * is a configuration or an outage error, never `NOT_FOUND`: a caller must not read it as an answer about its own
 * request.
 */
export function createServiceAccountAuth(options: { http: GcpHttpClient; serviceAccount: string; scopes: string[]; now?: () => number }): GcpAuth {
  if (!isValidEmail(normalizeEmail(options.serviceAccount))) {
    throw new GcpCoreError('CONFIG_INVALID', 'serviceAccount must be the e-mail address of a service account');
  }
  const now = options.now ?? (() => Date.now());
  let cached: { token: string; expires: number } | undefined;
  let inflight: Promise<string> | undefined;
  const refused = (err: unknown) => {
    const code = (err as GcpCoreError).code;
    if (code === 'FORBIDDEN' || code === 'NOT_FOUND') {
      return new GcpCoreError(
        'CONFIG_INVALID',
        'iamcredentials generateAccessToken refused: check that the service account exists, that the runtime identity has ' +
          'roles/iam.serviceAccountTokenCreator on it, and that the IAM Service Account Credentials API is enabled',
      );
    }
    if (code === 'CONFIG_INVALID' || code === 'UPSTREAM_UNAVAILABLE' || code === 'UPSTREAM_ERROR') return err;
    return new GcpCoreError('UPSTREAM_ERROR', 'iamcredentials generateAccessToken failed');
  };
  const mint = () =>
    options.http.request<{ accessToken?: unknown; expireTime?: unknown }>({
      method: 'POST',
      url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(options.serviceAccount)}:generateAccessToken`,
      body: { scope: options.scopes },
      // Minting a token again is harmless.
      retry: true,
      target: 'iamcredentials',
      operation: 'generateAccessToken',
    });
  const load = async () => {
    const res = await mint().catch(err => {
      throw refused(err);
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
