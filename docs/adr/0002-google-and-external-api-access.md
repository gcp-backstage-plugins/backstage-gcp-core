# 0002 — Google and external API access: ADC only, plain REST over `google-auth-library`, a simulated twin per dependency

**Status:** Accepted — 2026-12-06 (SUITE.md §3, §5; spec §3.4)

## Context

gcp-core calls Google Cloud APIs (Cloud Identity, Service Usage, Cloud Asset Inventory, Resource Manager, BigQuery)
and third parties (Jira Data Center and Cloud, GitLab, GitHub, a webhook, an HTTP directory, SMTP). The spec requires
"zero static service account JSON keys", the quota project header, short-TTL caching and a scope guard; SUITE.md §5
requires a deterministic simulated mode for every external dependency and structured logs without tokens.

Facts (read 2026-12-06):

- ADC resolution order and Workload Identity Federation:
  [Application Default Credentials](https://docs.cloud.google.com/docs/authentication/application-default-credentials),
  [Workload Identity Federation](https://docs.cloud.google.com/iam/docs/workload-identity-federation).
- The quota project is sent with the `x-goog-user-project` header
  ([Set the quota project](https://docs.cloud.google.com/docs/quotas/set-quota-project)); the caller needs
  `serviceusage.services.use` on that project ([Service Usage access control](https://docs.cloud.google.com/service-usage/docs/access-control)).
- OAuth scope `https://www.googleapis.com/auth/cloud-platform`
  ([OAuth 2.0 scopes for Google APIs](https://developers.google.com/identity/protocols/oauth2/scopes)).
- List methods page with `pageToken` / `nextPageToken`
  ([API design: list pagination](https://docs.cloud.google.com/apis/design/design_patterns#list_pagination)).

## Options

1. Generated `googleapis` clients: one package for every Google API, large install, still needs ADC.
2. One `@google-cloud/*` client per API: several heavy dependencies (gRPC for some).
3. **`google-auth-library` for ADC, plain REST over `fetch`** with one shared HTTP client.

## Decision

- **Credentials**: ADC only (`createAdcAuth`), no key file option in configuration; `quotaProject` adds
  `x-goog-user-project`. Third-party secrets come from configuration (`${VAR}`), `@visibility secret` in
  `config.d.ts`.
- **HTTP**: `createGcpHttpClient` — bearer token, quota header, JSON, bounded retries with exponential backoff on 429 and
  5xx (3 attempts), 30 s timeout, mapping to the suite error codes, telemetry per call; response bodies are never logged.
- **Endpoints** (implemented in LOT-002/LOT-003, each cited in its code):
  - Cloud Identity Groups v1: `groups.lookup`, `groups.memberships.list`, `memberships.searchTransitiveGroups`,
    `memberships.checkTransitiveMembership`, `memberships.create`, `memberships.lookup`, `memberships.delete`
    ([reference](https://docs.cloud.google.com/identity/docs/reference/rest)).
  - Service Usage v1: `services.list`, `services.get`, `services.enable`, `services.disable`
    ([reference](https://docs.cloud.google.com/service-usage/docs/reference/rest)).
  - Cloud Asset Inventory v1: `searchAllIamPolicies`, `searchAllResources`
    ([reference](https://docs.cloud.google.com/asset-inventory/docs/reference/rest/v1/TopLevel)).
  - BigQuery v2: `jobs.query`, `jobs.getQueryResults`, named parameters
    ([jobs.query](https://docs.cloud.google.com/bigquery/docs/reference/rest/v2/jobs/query),
    [parameterized queries](https://docs.cloud.google.com/bigquery/docs/parameterized-queries)).
  - Admin SDK Directory API (`google-workspace` directory, read only): `users.get`, `users.list`
    ([reference](https://developers.google.com/workspace/admin/directory/reference/rest/v1/users)); its optional token
    of a named service account: IAM Credentials `generateAccessToken`
    ([reference](https://docs.cloud.google.com/iam/docs/reference/credentials/rest/v1/projects.serviceAccounts/generateAccessToken)).
- **Simulators**: every client, resolver and provider has a deterministic in-memory twin selected by configuration;
  with no `gcpCore` configuration the service is fully simulated (dev app with zero cloud).
- **Writes**: clients expose writes; `createGcpCoreService` wraps them in the shadow boundary (`shadowWrite()`), so a direct call through `GcpCoreService.clients` honours shadow mode. A caller that wraps a write itself is not shadowed twice when gcp-core's shadow mode is off; when it is on, the write is refused with `CONFIG_INVALID` even inside a caller's `shadowWrite()` whose own shadow mode is off (mixed settings fail closed, operator decision 2026-12-16; SUITE.md §5).

## Consequences

- Small install: one Google dependency. Each REST shape we rely on is typed by hand and cited; a field we could not
  confirm is not used.
- The simulators are part of the public contract: sibling plugins test against them.

## Open questions

- None for LOT-001. LOT-002 verifies each request and response field against the cited references before use.
