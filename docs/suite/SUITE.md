# GCP plugin suite for Backstage: shared conventions

**TL;DR**: five open-source (Apache-2.0) Backstage plugins share one foundation (`gcp-core`), one set of
conventions and one visual identity, so that an adopter installs them one by one or together without glue code.
This file is the contract every repository of the suite follows. It lives in `backstage-gcp-core` and is linked
from the `AGENTS.md` of every other repository. A change here is a change for the whole suite: open an issue in
this repository first.

Status: decisions D1–D12 accepted by the operator on 2026-12-06, amended the same day by G1–G5 (recorded in each
repository's `docs/DECISIONS.md`). The suite is published by the GitHub organization `gcp-backstage-plugins`.
Belayline is only the agentic harness the repositories follow (`.harness/`), not the suite's name (G4).

## 1. The repositories

| Plugin id | Repository (`gcp-backstage-plugins/…`; former name under `francoisgn/`) | Role | Depends on |
|---|---|---|---|
| `gcp-core` | `backstage-gcp-core` (formerly `backstage-gcp-core-specs`) | Shared foundation: GCP auth (ADC/WIF), GCP clients, project access resolver, directory, notifications, ITSM, GitOps, audit/CSV/shadow helpers, shared UI | — |
| `gca-license-manager` | `backstage-gca-license-manager` (formerly `backstage-sub-manager-gca`) | Gemini Code Assist named-user licenses | `gcp-core-node`, `gcp-core-react` |
| `looker-core-admin` | `backstage-looker-core-admin` (formerly `backstage-sub-manager-looker-core`) | Looker (Google Cloud core) access, seats, FinOps | `gcp-core-node`, `gcp-core-react` |
| `gcp-spend-protection` | `backstage-gcp-spend-protection` | Budgets, pacing and growth alerts, reversible caps | `gcp-core-node`, `gcp-core-backend`, `gcp-core-react` |
| `gcp-api-allowlist` | `backstage-gcp-api-allowlist` (formerly `backstage-gcp-api-whitelisting`) | GitOps self-service of GCP APIs | `gcp-core-node`, `gcp-core-backend`, `gcp-core-react` |
| `apigee-explorer` | `backstage-apigeeX-explorer` | Apigee X explorer (already started, same identity) | none today |

The repositories were transferred to the `gcp-backstage-plugins` organization and renamed on 2026-12-06; GitHub
redirects the old URLs. Documents link the new names; the clone URL shown is SSH
(`git@github.com:gcp-backstage-plugins/<name>.git`), with HTTPS as the alternative. Descriptions, topics and the social
preview are applied by the operator (the coding session cannot write repository settings).

Standalone Go portal `gcp-gca-lic-mgmt`: kept in maintenance; it is the **behavioural oracle** of
`gca-license-manager` (its wiki functional specification and its tests are ported as test scenarios, D1). The
generic fork lessons (`docs/spec/fork-lessons-*.md` in the GCA repository) are implemented in the Backstage plugin,
not back-ported to the Go code.

## 2. Packages and names

- npm scope **`@gcp-backstage`** (G4, replaces the `@belayline` proposal of D4). gcp-core renamed first and ships the
  rename in a pin; each plugin switches its scope at that pin bump, outside `.harness/`.
- Package names: `@gcp-backstage/backstage-plugin-<id>` (frontend), `-backend`, `-common`, `-node` (backend library),
  `-react` (frontend library), `@gcp-backstage/backstage-plugin-scaffolder-backend-module-<id>` (Scaffolder actions).
- Every package: `"license": "Apache-2.0"`, `backstage.role` set, `backstage.pluginId` set, `publishConfig.access: public`.
- Until npm publication (D5), a plugin repository consumes `gcp-core` packages through a Yarn 4 git dependency pinned to
  a commit: `git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-node&commit=<sha>`.
  A bump of that commit is a normal PR.

## 3. Platform targets

| Item | Choice |
|---|---|
| Backstage | release `1.57.4` (`backstage.json`), upgrades via `yarn backstage-cli versions:bump` |
| Node | `^24.15.0 \|\| ^26.13.0`; Yarn 4 committed in `.yarn/releases` |
| Backend | **New Backend System only** (`createBackendPlugin`, `createBackendModule`, `createServiceRef`) |
| Frontend | **New frontend system** (`createFrontendPlugin`), plus a legacy `createPlugin` export from the same components |
| Database | PostgreSQL 16 through `coreServices.database` and Knex migrations run on start; tests run against a real PostgreSQL 16 (local cluster in the dev container, service container in CI). SQLite is never a target |
| Config | `config.d.ts` schema per plugin, `visibility: secret` on every credential |
| Validation | Zod on every API payload |
| Tests | Jest via `backstage-cli`; React Testing Library; `supertest` for routers; coverage ≥ 80 % on engines |

## 4. `gcp-core` shape (D2, ADR 0001 of `backstage-gcp-core`)

A plugin cannot call another plugin's extension points. The shared foundation is therefore a **service**, not a
plugin:

```text
gcp-core-common   isomorphic: types (ScopedGcpProject, ProjectAccessLevel, DirectoryAccount…), permission helpers,
                  suite constants, CSV sanitizer, error codes
gcp-core-node     backend library:
                    gcpCoreServiceRef (createServiceRef + defaultFactory)        → GcpCoreService
                      .auth           ADC/WIF GoogleAuth, quota project header
                      .projects       GcpProjectAccessResolver (gcp-iam | cloud-identity-group | backstage-catalog
                                      | composite | simulated), cached (TTL), scope guard
                      .itsm           GcpItsmHook (jira-dc | jira-cloud | gitlab-issue | github-issue | webhook | log)
                      .gitops         GcpGitOpsProvider (gitlab | github), branch + commit + MR/PR + pipeline status
                                      + optional auto-merge, off unless the operator allows the environment
                    clients:   CloudIdentityGroupsClient, ServiceUsageClient, CloudAssetClient, BigQueryReader
                               (each with a deterministic simulated twin)
                    directory: DirectoryProvider contract + catalog | http (bearer, header, oauth2-client-credentials
                               with token cache, optional second call) | google-workspace (Admin SDK Directory API,
                               read only) | ldap (LDAPS or StartTLS) | simulated
                    notify:    NotificationProvider contract + smtp | log | backstage-notifications; a `skipped`
                               result carries an optional `reason` (`shadow` | `no-recipient` | `log-only`); a
                               missing or unknown reason reads as "no reason given"
                    helpers:   shadowWrite() write boundary, withAdvisoryLock(), audit-log table helper,
                               toCsvStream() (formula-injection safe), paginated query helper, telemetry recorder
                  Adopters replace a part by overriding the service factory in their backend (documented), or by
                  module-level extension points of the consuming plugin when the variation is plugin-specific.
gcp-core-backend  optional plugin `gcp-core`: REST /api/gcp-core/v1 (my projects, health), used by the shared project
                  picker; registers nothing the other plugins require server-side
gcp-core-react    frontend library: ProjectPicker, CsvExportButton, AuditLogTable, KpiTile, PeriodSelector,
                  ShadowModeBadge, StatusChip (RAG), EmptyState; theme tokens of §8; built on `@backstage/ui`
```

Plugin-specific GCP clients stay in their plugin: Consumer Procurement (GCA), Cloud Billing Budgets and enforcement
(spend), Looker API 4.0 (Looker).

## 5. Behaviour conventions

| Topic | Rule |
|---|---|
| REST | `/api/<pluginId>/v1/...`; `GET /v1/health` public; errors `{ error: { code, message, details? } }` |
| Permissions | `<prefix>.<resource>.<action>` declared in `-common`, registered with `coreServices.permissionsRegistry`; prefixes `gcp.core.*`, `gca.*`, `looker.*`, `gcp.spend.*`, `gcp.apiallowlist.*`. Never rely on frontend hiding |
| Identity | lowercased e-mail of the signed-in user (`coreServices.userInfo`) is the key; one e-mail format for the suite, gcp-core-common `isValidEmail` (valid once normalised: keep `normalizeEmail(value)`, never the raw value) and `isCanonicalEmail` (usable as it is); an address outside it is refused or ignored with a warning naming it (a value not shaped like an address is logged as `<not an address>`), never silently: a plugin that builds `createUserIdentityResolver` passes its `logger` |
| Writes | every external write goes through `shadowWrite()`; **shadow mode is the default** in example config (`<root>.shadowMode: true`); a skipped write is logged and audited as `shadow_skip`. The boundary lives inside gcp-core for everything it exposes: the ITSM hook, notifications, GitOps and the write methods of `GcpCoreService.clients` (Cloud Identity `addMember` / `removeMember`, Service Usage `enableService` / `disableService`) are wrapped in `createGcpCoreService`, built-in or override alike (a built-in simulated twin excepted). A plugin that wraps such a call in its own `shadowWrite()` must run **gcp-core-node 0.2.0 or later (the merge of PR #74, closing #71)**. Sibling plugins pin a commit (ADR 0004), so the version alone does not tell: a maintainer checks that a pinned commit is at or after that merge with `git merge-base --is-ancestor <merge-sha-of-#74> <pinned-sha>` in a clone of gcp-core (exit 0 means yes), or reads the `version` of the installed `@gcp-backstage/backstage-plugin-gcp-core-node` (`yarn why`), which is 0.2.0 from that merge on. It must run that version (an older one does not mark the scope: with `gcpCore.shadowMode` on the core silently skips the write while the plugin records `executed`, and with it off every write is audited twice; the core logs a warning when it shadows a direct write). With that version, inside that `write()` the core wrapper is a pass-through when `gcpCore.shadowMode` is off (one audit entry, the plugin's; one real call when its own shadow mode is off). **Mixed shadow settings fail closed** (operator decision 2026-12-16): when `gcpCore.shadowMode` is on, a client write is never sent, even inside a `shadowWrite()` whose own shadow mode is off; the core refuses it with `CONFIG_INVALID` (an inconsistent configuration the operator fixes; the code is in the suite table, HTTP 500) and logs a warning, and the plugin's boundary audits the write as failed. Keep the two switches aligned. A plugin's own Google clients (not exposed by gcp-core) must be wrapped by the plugin |
| Jobs | `coreServices.scheduler` + PostgreSQL advisory lock + `job_runs` table + manual "Run now" (super admin) |
| Audit | append-only `<prefix>_audit_log` (id, occurred_at, actor, action, target, reason, ticket_ref, dry_run, details_json) |
| CSV | every admin table exports all matching rows, delimiter `;` or `,`, cells starting with `= + - @` prefixed |
| Telemetry | outbound call telemetry table (target, operation, origin UX/JOB/ADMIN, duration_ms, outcome), 10-day retention |
| Logs | structured, no PII beyond the e-mail key, never a token or a directory payload |
| Credentials | ADC/WIF only for Google; other secrets from config env vars (`${VAR}`), `visibility: secret` |
| Simulators | every external dependency has a deterministic simulated mode selected by config; `yarn start` of the dev app runs with zero cloud |
| Links | HTTPS only; placeholder domains (`example.com/.org/.net`) refused at start in production; empty link = hidden |

## 6. Adopter integration (D12)

Every plugin repository ships, as a public contract changed backward compatibly:

- `HOW_TO_INTEGRATE.md`: the step-by-step playbook an agent follows in the adopter's Backstage (inspect, configure,
  grant IAM, wire, verify, **report upstream**), each step listing what to stop and ask about.
- `templates/app-config.example.yaml`: every key, annotated, placeholders only.
- `templates/backend-wiring.ts` and `templates/frontend-wiring.tsx` (new and legacy systems).
- `templates/terraform/`: IAM bindings and custom roles for the plugin's service account (least privilege).
- `templates/ci/gitlab/` and `templates/ci/github/`: jobs the adopter needs (GitOps targets, exports), actions pinned
  by SHA, WIF bound to one protected branch subject, no long-lived key. Both because adopters move between them.
- ITSM: Jira Data Center **and** Jira Cloud; GitOps: GitLab self-managed **and** GitHub.
- `docs/iam-permissions.md`: every permission, why, and on which resource.

## 7. Upstream first (forks and adopters)

Every repository's `AGENTS.md` carries the fork section of the Belayline harness, with `Upstream issues: ask` (operator decision
Q8) and this rule, which agents read first: **a problem, a missing hook or a hard-coded value found while
integrating is reported upstream (Fork change, bug or feature form) before any local patch; a local patch without
an upstream issue is a defect of the integration.** `HOW_TO_INTEGRATE.md` ends with that step.

## 8. Visual identity

**Screens** (decision `ui.backstage-ui`): every plugin builds its screens with `@backstage/ui`, the official Backstage
component library, and the kit `gcp-core-react`. No hand-made control where the library or the kit has one (no raw
`<button>`, `<select>`, `<input>`, `<table>` or `<dialog>`); colours, spacing, type and radii come from the
`--bui-*` design tokens, so that light and dark follow the portal. Text reaches WCAG AA contrast in both themes.
`@backstage/ui` is a peer dependency of a frontend package (the app owns the one copy). The accents below identify
the plugins in banners and diagrams; they are not text colours.

One family, one accent per plugin. Dark background `#121417`, text `#E6E6E6`, Backstage teal `#9BF0E1` as the suite
accent, Roboto / Roboto Mono for banners, **Excalifont** for diagrams (Excalidraw sources versioned, `.svg` exported).

| Plugin | Accent | Glyph idea |
|---|---|---|
| gcp-core | `#9AA0A6` (graphite) | foundation blocks |
| gca-license-manager | `#A142F4` (violet) | seat + key |
| looker-core-admin | `#4285F4` (blue) | seat tiers |
| gcp-spend-protection | `#F29900` (amber) | gauge + shield |
| gcp-api-allowlist | `#1E8E3E` (green) | switchboard |
| apigee-explorer | `#9BF0E1` (teal) | matrix (existing) |

Banner 1280×320 (`docs/assets/banner.{html,png}`), social preview 1280×640 (`docs/assets/social-preview.{html,png}`),
generated from HTML with Playwright by `docs/suite/brand/_build/build.js` (sources and images in `docs/suite/brand/`,
rules in `docs/suite/brand/suite/BRAND.md`); no logo or brand mark of Backstage, Google or their products, names used
nominatively ("plug-in for Backstage"). The suite mark reads "GCP Backstage Plugins"; the images never say
"Belayline" (G4).

## 9. README (Belayline harness README standard + suite additions)

Header, in the order of the README house style (`/readme:readme-style`): banner (`docs/assets/banner.png`), centered
title, tagline, licence line, then one centered badge row: CI, Backstage version, TypeScript, Google Cloud product,
status, AGENTS.md, licence, **Contributions welcome**, **Buy Me a Coffee** (`https://buymeacoffee.com/francoisgn`) (each linked to its evidence). Then a TL;DR,
"What it changes", "How it works" (Excalidraw diagram and the same in text), progress (generated), quick start, configuration, source map, "Part of the suite"
table (§1), Contributing (issue first, upstream first), licence. Description and topics live in
`.github/repo-settings.json`.

## 10. Delivery

Milestones M1–M4 of each spec are epics (`type: epic`, `LOT-NNN`), tasks are sub-issues carrying intent, test plan
(TDD) and definition of done. Order: `gcp-core` M1 (contracts and simulators) unblocks the four plugins, which then
run in parallel. A deviation from a spec is an ADR plus an operator decision in `docs/DECISIONS.md`, never a silent
change.

Merge policy (G2): one draft PR per repository, from the session branch to `master`. Agents keep pushing to the
session branch, never merge and never change a PR's state; the orchestrator moves it to Ready and merges it once
every review verdict is APPROVED and CI is green.
