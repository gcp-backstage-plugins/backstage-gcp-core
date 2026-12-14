# CLAUDE.md

Instructions for coding agents (Claude Code reads this file; other agents read `AGENTS.md`). Product details: [README.md](README.md).

<!-- harness:begin harness -->
## Shared harness: Belayline 0.10.1

This block is managed by `scripts/harness-sync.sh`, which lives in the [Belayline](https://github.com/francoisgn/belayline-agentic-harness) harness repository, not in this repository: do not edit it here (propose changes in the harness). To update: skill `/harness-update`, or, from the root of this repository, clone the harness at the wanted tag next to it (`git clone --depth 1 --branch vX.Y.Z https://github.com/francoisgn/belayline-agentic-harness.git ../belayline`) then run `../belayline/scripts/harness-sync.sh --target .` (`.harness/docs/ADOPTION.md` §Updates).

**Precedence**: the project rules win over the harness. The project records each deviation from the harness, with its reason, in the "Harness overrides" section of its `AGENTS.md`; its settings go in `.harness/config.json`; everything outside this block belongs to the project. Order on a conflict: "Harness overrides" section, then the rest of the project rules (`AGENTS.md`, `CLAUDE.md`), then `.harness/config.json`, then `.harness/docs/`. Report an unresolved conflict in an issue of the project.

@.harness/docs/ESSENTIALS.md

Read as the task requires (not loaded by default): method `.harness/docs/METHODOLOGY.md`, conventions `.harness/docs/CONVENTIONS.md`, lessons `.harness/docs/LESSONS.md` (self-review before every PR), reviews `.harness/docs/REVIEW-ROUNDS.md`, orchestration and model choice `.harness/docs/ORCHESTRATION.md`, branches and releases `.harness/docs/BRANCHING-RELEASE.md`, CI budget and security `.harness/docs/CI-BUDGET.md`, project README `.harness/docs/README-STANDARD.md`, Mac handoff `.harness/docs/MAC-HANDOFF.md`.
Skills: `/intent`, `/lot-start`, `/lot-finish`, `/local-check`, `/review-round`, `/feedback-triage`, `/lessons-check`, `/readme-update`, `/status-report`, `/compliance-review`, `/lesson-propose`, `/harness-update`.
<!-- harness:end harness -->

## The project
Apache-2.0 shared foundation of the GCP plugin suite for Backstage (SUITE.md §4, ADR 0001, ADR 0003): a
Backstage service `gcpCoreServiceRef` (ADC auth, project access resolvers, ITSM, GitOps, directory, notifications,
Google clients with simulated twins) plus helpers. Four packages, yarn workspace `plugins/*`:
`plugins/gcp-core-common` (isomorphic contracts), `plugins/gcp-core-node` (backend library, the service),
`plugins/gcp-core-backend` (optional REST plugin `gcp-core`), `plugins/gcp-core-react` (UI kit). Suite contract:
`docs/suite/SUITE.md` (authoritative). Public contract for adopters: the packages' exports, `templates/`,
`HOW_TO_INTEGRATE.md`, `docs/iam-permissions.md`. Status: pre-alpha, built in lots (`docs/LOTS.md`).

## Build and tests
- `bash scripts/local-check.sh` (`--quick` for changed paths): replays `.github/workflows/ci.yml` (markdownlint,
  actionlint, JSON validity, README check, diagrams, genericity guard and its tests, harness docs checks, Node job);
  full mode ends with `scripts/yarn-audit.sh`. A missing tool gives INCOMPLETE, never green.
- Node `^24.15.0 || ^26.13.0`. From the root:
  `yarn install --immutable && yarn tsc && yarn lint && yarn test --coverage && yarn build && yarn check:generated`.
  Integration tests need PostgreSQL 16: `bash scripts/with-test-postgres.sh yarn test` starts a throwaway cluster
  (or set `BACKSTAGE_TEST_DATABASE_POSTGRES16_CONNECTION_STRING`); never SQLite. `yarn test` count must be > 0.
- Per package: `yarn workspace @gcp-backstage/backstage-plugin-gcp-core-<common|node|backend|react> test|lint|build`.
- Git-dependency packaging (ADR 0004): `prepack` builds each package; check a change to it by installing the package
  as a git dependency pinned to a pushed commit in a throwaway Yarn 4 project.
- Linux container is enough; nothing here needs a Mac.

## Project conventions
- Genericity (`docs/DECISIONS.md` › `repo.genericity`): no company-specific value; everything is configuration.
- English everywhere. Every Google, GitLab, GitHub or Jira endpoint used is cited (official docs URL) in the code.
- SUITE.md §5 behaviour conventions: REST `/api/<pluginId>/v1`, error envelope, `<prefix>.<resource>.<action>`
  permissions, lowercased e-mail identity, `shadowWrite()` for every external write, advisory-locked jobs, append-only
  audit, CSV formula-injection safety, 10-day call telemetry, no token or directory payload in logs, simulators.
- New dependency: justify it in ADR 0001 (dependency budget).

## Branches and CI
Model B: a single integration and default branch, `master`, protected (also in `.harness/config.json`). Branches
`<type>/<short-name>` with type in lot, fix, feat, chore, docs. CI: `.github/workflows/ci.yml` (project checks with a
PostgreSQL 16 service container, nothing on a draft) and `.github/workflows/harness.yml` (labels, hygiene, settings,
docs, security, flow dashboard).

## Project-specific labels
In `.github/labels.local.json`: `area: common`, `area: node`, `area: backend`, `area: react`, `area: templates`,
`area: docs`, `area: ci` (one per issue, by the code touched), `fork-change` (reports from forks) and `suite-contract`
(changes SUITE.md or an export used by the sibling plugins).
