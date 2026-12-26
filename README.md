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
> Pre-alpha: the contracts, the simulators and the real Google, ITSM, GitOps, directory and notification modes are in the code; the REST plugin, the UI kit and the adopter kit are being completed. Not on npm yet. See [Progress](#progress).

**TL;DR**: five Backstage plugins (Gemini Code Assist licences, Looker seats, spend protection, API allowlist, Apigee
explorer) all need the same things: Google credentials without keys, the list of projects a user may touch, a ticket
or a merge request for each change, a way to run writes in shadow first, an audit trail. gcp-core provides them once,
as a Backstage **service** (`gcpCoreServiceRef`) and three libraries, each part with a deterministic simulated twin so
that everything runs with zero cloud in development. Adopters replace any part (an internal CMDB, an in-house ITSM)
by overriding the service factory, without forking. Status: **pre-alpha**, the REST
plugin, the UI kit and the adopter kit are being completed (see [Progress](#progress)).

## Install

**Needs** Backstage 1.57 or compatible (New Backend System), PostgreSQL, Yarn 4 and Node 24 or 26. The packages come
from GitHub (nothing is on npm yet), pinned to this commit, the one recommended today:

```text
dd90eec3991badb85523fe5c75ecb231d6316e5f
```

It is the `<sha>` of [Install the packages](HOW_TO_INTEGRATE.md#3-install-the-packages); the whole playbook is
[HOW_TO_INTEGRATE.md](HOW_TO_INTEGRATE.md). With plugins of the suite, move them and gcp-core together: GCA license manager, Looker core admin and API allowlist
at their recommended commits pin this one, and an application holds one gcp-core.
gcp-core starts in **shadow mode**: external writes are audited and skipped until you switch it off.

## What's new

In the recommended commit:

- **2026-12-25**: the built-in GitOps providers never write through a symbolic link, and their shadow preview reads the
  target branch: on GitLab the token needs `read_api`
  ([token rights](HOW_TO_INTEGRATE.md#5-wire), [#123](https://github.com/gcp-backstage-plugins/backstage-gcp-core/pull/123), [#129](https://github.com/gcp-backstage-plugins/backstage-gcp-core/pull/129)).
- **2026-12-25**: `lookupMember` reads one direct membership, with three reads at most ([#128](https://github.com/gcp-backstage-plugins/backstage-gcp-core/pull/128)).
- **2026-12-25**: audit rows show local time with its zone, and the _Shadow mode_ badge is a button ([#124](https://github.com/gcp-backstage-plugins/backstage-gcp-core/pull/124)).
- **2026-12-25**: a change request is opened only on the files as they were read, and its commit messages end with a
  `Gcp-Core-Request` line: a rule on commit messages must allow it ([#115](https://github.com/gcp-backstage-plugins/backstage-gcp-core/pull/115)).
- **2026-12-22**: before you upgrade from 0.1.0, set `gcpCore.shadowMode: false` on a live deployment, else its Google
  writes stop; an e-mail shared by several catalog users is refused
  ([upgrade note](CHANGELOG.md), [#74](https://github.com/gcp-backstage-plugins/backstage-gcp-core/pull/74), [#87](https://github.com/gcp-backstage-plugins/backstage-gcp-core/pull/87)).

Changes and upgrade notes: [CHANGELOG.md](CHANGELOG.md) (its 0.3.0 section is not on npm yet), and the pending entries
of [changelog.d/](changelog.d/README.md). Newer than the recommended commit, so not in it: what that section says of
#130 and #133 (`previewChangeRequest` and the typed reasons of a refusal), and its last entries, on the CI templates and
the `tfvars` and JSON mutations.

## What it changes, concretely

What the code does today, in pre-alpha; what is left is in [Progress](#progress).

| Without it | With it |
|---|---|
| Each plugin re-implements Google auth, often with a JSON key | **ADC only** (Workload Identity Federation, attached service account), quota project header, one HTTP client with retries and telemetry |
| "Who may change this project?" is answered differently by each plugin | One **project access resolver**: IAM roles, Cloud Identity groups, catalog ownership, combinable, cached 5 min, inside a **scope guard** |
| Changes are made by hand, tickets are written afterwards | **ITSM hook** (Jira Data Center and Cloud, GitLab, GitHub, webhook) and **GitOps provider** (GitLab MR, GitHub PR, pipeline status) |
| A first run on production is a leap of faith | **Shadow mode by default**: every external write goes through `shadowWrite()`, skipped writes are audited as `shadow_skip` |
| Every plugin has its own audit table, CSV export and job locking | Shared **append-only audit**, **formula-safe CSV**, **PostgreSQL advisory locks**, **call telemetry** |
| Local development needs a cloud project | A **simulated twin** of every dependency: no cloud project needed |

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/functional-dark.svg">
  <img src="docs/diagrams/functional.svg" width="100%" alt="The path of one request. A portal user asks a suite plugin for a change; the plugin asks gcp-core whether this person may act on this project (IAM, groups or catalog, inside the configured scope). No: the plugin refuses. Yes: the plugin asks to write through shadowWrite(). With shadow mode on, the default, nothing is sent; with it off, the write goes to Google Cloud, a ticket, a change request or a message. Both cases go to the audit log. The adopter's platform team sets the modes, the scope and shadow mode, or replaces parts">
</picture>

The path of one request, with a plugin that acts on a project:

1. A portal user asks a **suite plugin** (its own repository) for a change.
2. **Project access**: the plugin asks gcp-core which projects this person may read, configure or administer. The
   answer comes from IAM roles, Cloud Identity groups, catalog ownership or a mix of them, is limited to
   `scopeProjects` / `scopeFolders`, and is cached. A project that is not in the answer: the plugin refuses.
3. **Write boundary**: every external write goes through `shadowWrite()`. With shadow mode **on** (the default),
   nothing is sent. With it **off**, the write reaches Google Cloud, a ticket, a change request or a message.
4. **Audit log**: who, what, target, and whether it was sent, failed or skipped (`shadow_skip`). Each plugin gives
   its own log to `shadowWrite()`; gcp-core's own writes are audited once the adopter passes `overrides.audit`, and
   only logged until then.

The **platform team** that installs the suite sets the modes, the scope and shadow mode under `gcpCore`, or replaces
a part with its own (`gcpCoreServiceFactory({ overrides })`). With no settings, outside production, every part is
simulated or only logs: no cloud, and nothing leaves. In production a missing mode stops the backend at start.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/architecture-dark.svg">
  <img src="docs/diagrams/architecture.svg" width="100%" alt="What the repository is made of. docs/suite/SUITE.md is the contract the suite plugins follow. gcp-core-react, the UI kit, calls the optional gcp-core-backend over REST, which injects the service of gcp-core-node; gcp-core-common is imported by the three others. gcp-core-node calls Google Cloud APIs, the company's tracker, Git forge, webhook, directory and mail, and uses the adopter's Backstage: app-config, catalog, notifications, PostgreSQL. The adopter kit (HOW_TO_INTEGRATE.md, templates/) is copied into that Backstage. The CI calls the reusable workflows of the Belayline harness">
</picture>

| Package | Role | What it holds |
|---|---|---|
| `@gcp-backstage/backstage-plugin-gcp-core-common` | isomorphic | types, access levels, `gcp.core.*` permissions, error envelope, redaction, CSV sanitizer, Zod contracts |
| `@gcp-backstage/backstage-plugin-gcp-core-node` | backend library | `gcpCoreServiceRef`, resolvers, clients and their simulated twins, helpers |
| `@gcp-backstage/backstage-plugin-gcp-core-backend` | backend plugin (optional) | REST `/api/gcp-core/v1`: health, my projects |
| `@gcp-backstage/backstage-plugin-gcp-core-react` | frontend library | `ProjectPicker`, `KpiTile`, `AuditLogTable`, `StatusChip`, `CsvExportButton`, `RequiredSelect`, `BreakableText`, theme tokens |

Around the packages:

- **Suite plugins**, in their own repositories, follow [`docs/suite/SUITE.md`](docs/suite/SUITE.md), render the UI kit
  and inject the service; they pin these packages by commit.
- **`gcp-core-node`** calls Google Cloud APIs with keyless credentials (ADC), and the company's tracker, Git forge,
  webhook, directory and mail server, each chosen by configuration. From the adopter's Backstage it uses the
  configuration, the catalog, the notifications and, for the audit, telemetry and job-lock helpers, PostgreSQL.
- **The adopter kit** ([HOW_TO_INTEGRATE.md](HOW_TO_INTEGRATE.md), [`templates/`](templates/)) is copied into the
  adopter's repository: configuration, wiring, Terraform IAM, CI jobs.
- **The CI** (`.github/workflows/`) runs the repository checks, the build and the tests on PostgreSQL, and calls the
  reusable workflows of the [Belayline](https://github.com/francoisgn/belayline-agentic-harness) harness.

Diagram sources and how to regenerate them: [docs/diagrams/README.md](docs/diagrams/README.md). Decisions:
[ADR 0001](docs/adr/0001-architecture-and-packages.md) (packages),
[ADR 0003](docs/adr/0003-gcp-core-is-a-service-not-a-plugin.md) (a service, not a plugin).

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

## Use it in a backend plugin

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

With no `gcpCore` configuration everything is simulated. Every key:
[`templates/app-config.example.yaml`](templates/app-config.example.yaml). To work on this repository: [CONTRIBUTING.md](CONTRIBUTING.md).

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
