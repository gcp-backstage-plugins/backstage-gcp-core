# 0001 — Architecture and packages: four packages, New Backend System only, dependency budget

**Status:** Accepted — 2026-12-06 (operator decisions D2, D4, D5 of the session of 2026-12-06; SUITE.md §2–4)

## Context

`gcp-core` is the shared foundation of five Backstage plugins (SUITE.md §1): GCP authentication, the "which projects
can this user see or configure" resolver, ITSM, GitOps, directory, notifications and the write, audit, CSV and
telemetry conventions of SUITE.md §5. Four sibling repositories consume it before any npm publication. The spec
(`docs/spec/gcp-core-spec.md` §2) proposed two packages, `gcp-core-common` and `gcp-core-backend` with extension
points; SUITE.md §4 (operator decision D2) replaced that with a service and four packages (ADR 0003 explains why).

Facts (read 2026-12-06):

- Package roles of the Backstage CLI: `common-library` (isomorphic), `node-library` (backend library), `web-library`
  (frontend library), `backend-plugin` ([Build system](https://backstage.io/docs/tooling/cli/build-system)).
- Services are declared with `createServiceRef` and implemented with `createServiceFactory`; a service ref may carry a
  `defaultFactory` so consumers need no registration
  ([Services](https://backstage.io/docs/backend-system/architecture/services),
  [Defining a service](https://backstage.io/docs/backend-system/building-plugins-and-modules/index)).

## Options

1. Spec layout: `-common` + `-backend` plugin exposing extension points. Rejected: extension points of a plugin are
   only reachable by modules of that same plugin (ADR 0003).
2. One `-node` package with everything. Rejected: the frontend kit and the isomorphic contracts would drag Node code
   into browsers.
3. **Four packages of SUITE.md §4.**

## Decision

| Package | Role | Content |
|---|---|---|
| `@gcp-backstage/backstage-plugin-gcp-core-common` | `common-library` | Types (`ScopedGcpProject`, `ProjectAccessLevel`, `DirectoryAccount`, ITSM/GitOps/notification/audit/telemetry DTOs), `gcp.core.*` permissions, error envelope, CSV sanitizer, Zod REST contracts, suite constants |
| `@gcp-backstage/backstage-plugin-gcp-core-node` | `node-library` | `gcpCoreServiceRef` and `GcpCoreService`, auth, resolvers, ITSM, GitOps, directory, notifications, Google clients with simulated twins, helpers (`shadowWrite`, `withAdvisoryLock`, audit, telemetry, `toCsvStream`, pagination), user identity resolver |
| `@gcp-backstage/backstage-plugin-gcp-core-backend` | `backend-plugin` (`gcp-core`) | Optional REST `/api/gcp-core/v1` (health, my projects) for the shared project picker |
| `@gcp-backstage/backstage-plugin-gcp-core-react` | `web-library` | `ProjectPicker`, `CsvExportButton`, `AuditLogTable`, `KpiTile`, `PeriodSelector`, `ShadowModeBadge`, `StatusChip`, `EmptyState`, theme tokens |

Import boundaries are enforced by `yarn lint` (per-package `.eslintrc.js` through `scripts/eslint-import-boundary.cjs`):
`-common` imports no Backstage backend or frontend package, backend packages never import `-react` or browser-side
Backstage packages, `-react` never imports a backend package. No legacy `createRouter` wiring; backend code uses the
New Backend System only. `-react` components are built from `@backstage/ui` and its design tokens (amendment of
2026-12-23, operator decision `ui.backstage-ui`, #98; before it they were plain React with inline styles), and still
read the CSS variables `--gcp-suite-*` first.

### Dependency budget

Every runtime dependency beyond `@backstage/*` is justified here; a new one needs an amendment of this ADR.
`@backstage/ui` is listed too, although it is a Backstage package, because it is a **peer** dependency.

| Dependency | Package | Why |
|---|---|---|
| `google-auth-library` | `-node` | Application Default Credentials (WIF, attached service account) with token caching, the official Google client for Node ([repository](https://github.com/googleapis/google-auth-library-nodejs)); the generated `googleapis` clients are not used, to keep the install small (ADR 0002); one suite-wide major, 11.x, which requires Node 22 or later (`docs/DECISIONS.md` `deps.google-auth`) |
| `knex` | `-node` | Types and query builder of the `coreServices.database` client (Backstage's database service returns a Knex instance, [Database service](https://backstage.io/docs/backend-system/core-services/database)) for the audit, telemetry and advisory-lock helpers |
| `zod` | `-common`, `-node`, `-backend` | Validation of every API payload (SUITE.md §3) |
| `@backstage/ui` (peer, `^0.20.0`) | `-react` | The component library of the suite (amendment of 2026-12-23, operator decision `ui.backstage-ui`). `0.20.x` is the version of Backstage release 1.57.4 (`backstage.json`; [release manifest](https://github.com/backstage/versions/blob/main/v1/releases/1.57.4/manifest.json)), already in the tree through `@backstage/core-app-api`. A peer, not a dependency: the app owns the one copy and its style sheet, and a `0.x` caret does not span minors, so a regular dependency would install a second copy beside the app's at the next Backstage release. At that release, the range moves with `backstage.json` |
| `express`, `express-promise-router` | `-backend` | The router mounted on `coreServices.httpRouter` |
| `@backstage/catalog-client` | `-node` | `CATALOG_FILTER_EXISTS` for the catalog query of the `backstage-catalog` resolver; part of the Backstage release already in the tree (no new third-party code) |
| `@backstage/plugin-catalog-node` | `-node`, `-backend` | `catalogServiceRef` for the user identity resolver and the `backstage-catalog` access resolver |
| `nodemailer` | `-node` | The `smtp` notification provider builds its transport from configuration ([nodemailer SMTP transport](https://nodemailer.com/smtp/)); no runtime dependency of its own, MIT-0, types included. Amendment of 2026-12-06, operator decision #29 |
| `@backstage/plugin-notifications-node` | `-node` | `notificationService`, attached by the default service factory for the `backstage-notifications` provider ([Notifications](https://backstage.io/docs/notifications/)); part of the Backstage release. Amendment of 2026-12-06, operator decision #29 |

| `ldapts` ^9.3.11 | `-node` | The `ldap` directory: LDAP client with LDAPS and StartTLS (issue #90); accepted by the operator on 2026-12-23, see the amendment below |

#### Amendment of 2026-12-23: `ldapts` (#90)

**Status: ACCEPTED** by the operator on 2026-12-23, with the 7-day age gate waived for `ldapts@9.3.11` only,
until 2026-12-30 (`docs/DECISIONS.md` `deps.ldapts`).

- **Why a dependency**: LDAP is a binary protocol (BER, [RFC 4511](https://www.rfc-editor.org/rfc/rfc4511)); writing
  a client is more code and more risk than using one.
- **Source**: [repository](https://github.com/ldapts/ldapts). **Licence** MIT. **Engines** Node 22 or later, inside the repository's range.
- **Transitive dependencies**: one, `strict-event-emitter-types` 2.0.0 (type declarations only).
- **Maintenance**: releases in September, November and December 2026; one npm maintainer (a risk to accept).
- **Alternatives**: `ldapjs` is marked decommissioned on npm; no `node:` module speaks LDAP.
- **Why 9.3.11** (published 2026-12-22): 9.3.7 to 9.3.11 fix the StartTLS upgrade, and gcp-core relies on those fixes
  in StartTLS mode. LDAPS does not use that code. The one-connection rule of the provider is kept on top of them.
  The exception has ended: the version cleared the 7-day gate on 2026-12-29 at 21:46 UTC, and its entry of
  `npmPreapprovedPackages` in `.yarnrc.yml` was removed on 2026-12-30 (#97).

The age gate protects against a compromised release, so 9.3.11 was compared with 9.3.6 on 2026-12-23:

| Check | Result |
|---|---|
| Files of the two published packages | 115 in both, same names; 10 differ: `README.md`, `package.json`, four built files in `dist/`, `src/Client.ts`, `src/MessageParser.ts`, `src/StatusCodeParser.ts`, `src/errors/resultCodeErrors/MoreResultsToReturnError.ts` |
| Every file outside `dist/` against the tag `v9.3.11` (and `v9.3.6`) of the repository | 111 compared for each version, 0 differ (`package.json` included) |
| `dist/` | Not rebuilt from source. Its differences were read: they follow the `src/` changes, plus hexadecimal literals written as such; same imports (`node:assert`, `crypto`, `events`, `net`, `tls`, `util`); no `eval`, `Function`, child process, environment read or URL |
| Dependencies and install scripts | `dependencies` unchanged; no `preinstall`, `install` or `postinstall` (`prepare` does not run for a registry package); only development dependencies and the package manager version changed |
| Registry integrity and signature | SHA-512 of both tarballs equals the registry's; the npm registry signature verifies for both |
| Provenance | SLSA v1 attestation of 9.3.11: same SHA-512, built by `.github/workflows/release.yml` of `ldapts/ldapts` on `main` from commit `d53d130`, which differs from the tag only by the version number and the changelog. Its signature verifies with the certificate of the bundle; the certificate chain to the Sigstore root was **not** verified (root not reachable from the session) |

An adopter can still inject its own transport (`overrides.smtpTransport`) or notification provider (`overrides.notifications`).

## Consequences

- Sibling plugins depend on `-common` and `-node` (backend) and `-react` (frontend); `-backend` is optional.
- Plugin-specific Google clients stay in their plugin (Consumer Procurement, Cloud Billing Budgets, Looker API).
- The package names are a working name (D4): renaming the scope before the first publication is a search and replace.
