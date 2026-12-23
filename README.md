<p align="center">
  <img src="docs/assets/banner.png" width="100%" alt="gcp-core, the shared foundation of the GCP plugin suite for Backstage: one answer to &quot;which Google Cloud projects can this person see or configure?&quot;, ADC auth, ITSM, GitOps, shadow writes and audit">
</p>

<h1 align="center">backstage-gcp-core</h1>

<p align="center">
  <strong>The shared foundation of the GCP plugin suite for Backstage (Google Cloud governance).</strong><br>
  <sub>ADC auth · project access resolver · ITSM and GitOps hooks · shadow writes · audit · React kit</sub>
</p>

<p align="center"><sub>license <a href="LICENSE">Apache-2.0</a></sub></p>

<p align="center">
  <a href="https://github.com/gcp-backstage-plugins/backstage-gcp-core/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/gcp-backstage-plugins/backstage-gcp-core/actions/workflows/ci.yml/badge.svg"></a>
  <a href="backstage.json"><img alt="Backstage" src="https://img.shields.io/badge/Backstage-1.57.4-9BF0E1?logo=backstage&amp;logoColor=black"></a>
  <a href="tsconfig.json"><img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&amp;logoColor=white"></a>
  <a href="docs/iam-permissions.md"><img alt="Google Cloud" src="https://img.shields.io/badge/Google_Cloud-ADC%20%2F%20WIF-4285F4?logo=googlecloud&amp;logoColor=white"></a>
  <a href="docs/LOTS.md"><img alt="Status" src="https://img.shields.io/badge/status-pre--alpha-orange"></a>
  <a href="AGENTS.md"><img alt="AGENTS.md" src="https://img.shields.io/badge/AGENTS.md-any_agent-111111"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
  <a href="CONTRIBUTING.md"><img alt="Contributions welcome" src="https://img.shields.io/badge/contributions-welcome-brightgreen"></a>
  <a href="https://buymeacoffee.com/francoisgn"><img alt="Buy Me a Coffee" src="https://img.shields.io/badge/Buy%20Me%20a%20Coffee-francoisgn-FFDD00?logo=buymeacoffee&amp;logoColor=black"></a>
</p>

> [!IMPORTANT]
> Pre-alpha: the contracts and simulators ship (M1); the real Google, ITSM and GitOps modes are being built. Not on npm yet. See [Progress](#progress).

**TL;DR**: five Backstage plugins (Gemini Code Assist licences, Looker seats, spend protection, API allowlist, Apigee
explorer) all need the same things: Google credentials without keys, the list of projects a user may touch, a ticket
or a merge request for each change, a way to run writes in shadow first, an audit trail. gcp-core provides them once,
as a Backstage **service** (`gcpCoreServiceRef`) and three libraries, each part with a deterministic simulated twin so
that everything runs with zero cloud in development. Adopters replace any part (an internal CMDB, an in-house ITSM)
by overriding the service factory, without forking. Status: **pre-alpha** — the contracts and simulators ship (M1);
the real Google, ITSM and GitOps modes are being built (see [Progress](#progress)).

## What it changes, concretely

The target once LOT-004 ships; in this pre-alpha only the simulated twins, the helpers and the contracts work
(see [Progress](#progress)).

| Without it | With it |
|---|---|
| Each plugin re-implements Google auth, often with a JSON key | **ADC only** (Workload Identity Federation, attached service account), quota project header, one HTTP client with retries and telemetry |
| "Who may change this project?" is answered differently by each plugin | One **project access resolver**: IAM roles, Cloud Identity groups, catalog ownership, combinable, cached 5 min, inside a **scope guard** |
| Changes are made by hand, tickets are written afterwards | **ITSM hook** (Jira Data Center and Cloud, GitLab, GitHub, webhook) and **GitOps provider** (GitLab MR, GitHub PR, pipeline status) |
| A first run on production is a leap of faith | **Shadow mode by default**: every external write goes through `shadowWrite()`, skipped writes are audited as `shadow_skip` |
| Every plugin has its own audit table, CSV export and job locking | Shared **append-only audit**, **formula-safe CSV**, **PostgreSQL advisory locks**, **call telemetry** |
| Local development needs a cloud project | A **simulated twin** of every dependency: `yarn start` with zero cloud |

## How it works

![Architecture: suite plugins inject gcpCoreServiceRef from gcp-core-node, which holds auth, the project access resolver (IAM, groups, catalog, composite, cache, scope), ITSM, GitOps, directory, notifications, Google clients and helpers, each with a simulated twin; it calls Google Cloud APIs and third parties, and the plugins' PostgreSQL holds audit, telemetry and job locks; gcp-core-common holds the isomorphic contracts; the optional gcp-core-backend serves REST to the gcp-core-react ProjectPicker. The real modes are planned, the contracts and simulators are shipped](docs/diagrams/architecture.svg)

Source: [`docs/diagrams/architecture.json`](docs/diagrams/architecture.json) (Excalidraw, rendered by
`python3 .harness/scripts/diagrams-render.py`). Decisions: [ADR 0001](docs/adr/0001-architecture-and-packages.md)
(packages), [ADR 0003](docs/adr/0003-gcp-core-is-a-service-not-a-plugin.md) (a service, not a plugin).

| Package | Role | What it holds |
|---|---|---|
| `@gcp-backstage/backstage-plugin-gcp-core-common` | isomorphic | types, access levels, `gcp.core.*` permissions, error envelope, CSV sanitizer, Zod contracts |
| `@gcp-backstage/backstage-plugin-gcp-core-node` | backend library | `gcpCoreServiceRef`, resolvers, clients and their simulated twins, helpers |
| `@gcp-backstage/backstage-plugin-gcp-core-backend` | backend plugin (optional) | REST `/api/gcp-core/v1`: health, my projects |
| `@gcp-backstage/backstage-plugin-gcp-core-react` | frontend library | `ProjectPicker`, `KpiTile`, `AuditLogTable`, `StatusChip`, `CsvExportButton`, theme tokens |

## Progress

<!-- harness:begin progress -->
| Lot | State | Done | Issue / PR |
|---|---|---|---|
| LOT-001 — Contracts and simulators | 🟢 shipped | 7/7 | [#1](https://github.com/gcp-backstage-plugins/backstage-gcp-core/issues/1) · [#33](https://github.com/gcp-backstage-plugins/backstage-gcp-core/pull/33) · [#70](https://github.com/gcp-backstage-plugins/backstage-gcp-core/pull/70) |
| LOT-002 — Real Google access and project resolution | 🟢 shipped | 9/9 | [#2](https://github.com/gcp-backstage-plugins/backstage-gcp-core/issues/2) |
| LOT-003 — Integrations | 🟢 shipped | 6/6 | [#3](https://github.com/gcp-backstage-plugins/backstage-gcp-core/issues/3) |
| LOT-004 — REST, UI kit and adopter kit | 🔴 blocked | 0/3 | [#4](https://github.com/gcp-backstage-plugins/backstage-gcp-core/issues/4) |
<!-- harness:end progress -->

States: ⚪ to do · 🔵 in progress · 🟠 in review · 🔴 blocked · 🟢 shipped.

## Quick start

**Not on npm yet** (operator decision D5). Use the packages from another repository as Yarn 4 git dependencies pinned
to a commit, in the workspace that uses them **and** in the root `resolutions` (ADR 0004; releases: [docs/RELEASING.md](docs/RELEASING.md)):

```json
{
  "dependencies": {
    "@gcp-backstage/backstage-plugin-gcp-core-node": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-node&commit=<sha>"
  },
  "resolutions": {
    "@gcp-backstage/backstage-plugin-gcp-core-common": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-common&commit=<sha>",
    "@gcp-backstage/backstage-plugin-gcp-core-node": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-node&commit=<sha>"
  }
}
```

Then, in a backend plugin:

```ts
import { gcpCoreServiceRef, shadowWrite } from '@gcp-backstage/backstage-plugin-gcp-core-node';

env.registerInit({
  deps: { gcpCore: gcpCoreServiceRef, logger: coreServices.logger },
  async init({ gcpCore, logger }) {
    const projects = await gcpCore.projects.listUserProjects('jane@example.com', [], 'configure');
    await shadowWrite({
      shadowMode: gcpCore.settings.shadowMode, logger, action: 'gcp.apiallowlist.api.enable',
      target: projects[0].projectId, actor: 'jane@example.com',
      write: () => gcpCore.clients.serviceUsage.enableService(projects[0].projectId, 'bigquery.googleapis.com'),
    });
  },
});
```

With no `gcpCore` configuration everything is simulated. Every key: [`templates/app-config.example.yaml`](templates/app-config.example.yaml);
installing in a company: [HOW_TO_INTEGRATE.md](HOW_TO_INTEGRATE.md).

Working on this repository (Node `^24.15.0 || ^26.13.0`, Yarn from `.yarn/releases`, PostgreSQL 16 for the
integration tests):

```bash
git clone git@github.com:gcp-backstage-plugins/backstage-gcp-core.git && cd backstage-gcp-core
# or over HTTPS: git clone https://github.com/gcp-backstage-plugins/backstage-gcp-core.git
yarn install --immutable && yarn tsc && yarn lint && yarn build
bash scripts/with-test-postgres.sh yarn test   # throwaway PostgreSQL 16 cluster for the integration tests
bash scripts/local-check.sh                    # the same checks as CI
```

## Configuration

`gcpCore` in `app-config.yaml` (schema [`plugins/gcp-core-node/config.d.ts`](plugins/gcp-core-node/config.d.ts)):
`shadowMode` (default `true`), `quotaProject`, `scopeProjects` / `scopeFolders`, `clients.mode`, `accessResolver`
(`mode`, `compositeOf`, `cacheTtlSeconds`, `gcpIam`, `groupPattern`, `catalog`), `itsm`, `gitops`, `directory`,
`notifications`. In production every mode must be set explicitly ([ADR 0005](docs/adr/0005-project-access-resolution.md)).
IAM: [docs/iam-permissions.md](docs/iam-permissions.md).

## Source map

What is in the repository today (the plan is [docs/LOTS.md](docs/LOTS.md)).

<!-- readme:begin sitemap -->
```text
README.md           — this page
AGENTS.md           — rules for coding agents, including those integrating the plugin
HOW_TO_INTEGRATE.md — the adopter playbook, for humans and agents: inspect, configure, wire, verify, report upstream
CLAUDE.md           — entry point for Claude Code: imports AGENTS.md and the Belayline essentials
CONTRIBUTING.md     — how to contribute: issue, branch, checks, draft PR, review
CODE_OF_CONDUCT.md  — participation rules
SECURITY.md         — how to report a vulnerability privately
docs/               — spec, ADRs, operator decisions, lot plan, IAM permissions, the suite contract (docs/suite/SUITE.md) and diagrams
plugins/            — the four packages: gcp-core-common (contracts), gcp-core-node (the service), gcp-core-backend (REST), gcp-core-react (UI kit)
templates/          — adopter kit: app-config example, backend and frontend wiring, Terraform IAM, CI jobs
LICENSE             — Apache-2.0
NOTICE              — attribution notice
backstage.json      — the Backstage release the workspace is pinned to
package.json        — yarn workspace root and its scripts
tsconfig.json       — shared TypeScript configuration
yarn.lock           — pinned dependency tree
scripts/            — local-check.sh (the CI replay), genericity guard, generated-file and import-boundary checks, release tooling
.github/            — CI and harness workflows, issue and PR templates, labels, repository settings
.harness/           — vendored Belayline harness (do not edit)
.claude/            — agents and skills of the harness for Claude Code
```
<!-- readme:end sitemap -->

## Part of the suite

The shared conventions of the suite live here: [docs/suite/SUITE.md](docs/suite/SUITE.md). The repositories, all under
`gcp-backstage-plugins`:

| Repository | Plugin | Uses gcp-core |
|---|---|---|
| [backstage-gcp-core](https://github.com/gcp-backstage-plugins/backstage-gcp-core) | gcp-core: this foundation | — |
| [backstage-gca-license-manager](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager) | Gemini Code Assist licence manager | `-node`, `-react` |
| [backstage-looker-core-admin](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin) | Looker (Google Cloud core) admin | `-node`, `-react` |
| [backstage-gcp-spend-protection](https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection) | Spend protection | `-node`, `-backend`, `-react` |
| [backstage-gcp-api-allowlist](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist) | API allowlist | `-node`, `-backend`, `-react` |
| [backstage-apigeeX-explorer](https://github.com/gcp-backstage-plugins/backstage-apigeeX-explorer) | Apigee X explorer | not yet |

## For coding agents

In **your company's** Backstage repository: read [AGENTS.md](AGENTS.md) and follow
[HOW_TO_INTEGRATE.md](HOW_TO_INTEGRATE.md) (inspect, configure, grant IAM, wire, verify, report upstream). **Upstream
first**: a missing hook or a hard-coded value is reported here before any local patch. In **this repository**:
[CONTRIBUTING.md](CONTRIBUTING.md), the lots of [docs/LOTS.md](docs/LOTS.md), the
[Belayline](https://github.com/francoisgn/belayline-agentic-harness) method vendored in `.harness/`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md): an issue first (upstream first if you integrate), a branch,
`bash scripts/local-check.sh`, a draft PR and a review by a model or person other than the author. Architecture
decisions: [docs/adr/README.md](docs/adr/README.md); operator decisions: [docs/DECISIONS.md](docs/DECISIONS.md).
Security flaws go through [SECURITY.md](SECURITY.md), never a public issue. Participation is governed by the
[Code of Conduct](CODE_OF_CONDUCT.md).

## License

[Apache License 2.0](LICENSE); see [NOTICE](NOTICE). The vendored harness in `.harness/` keeps its own MIT licence
([.harness/LICENSE](.harness/LICENSE)).
