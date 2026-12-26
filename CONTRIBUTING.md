# Contributing

Humans and coding agents follow the same path. The agents' rules are in [AGENTS.md](AGENTS.md) and `CLAUDE.md`; this
file is the way in for everyone. The project is **pre-alpha**: the code is built in lots, see
[docs/LOTS.md](docs/LOTS.md).

## In short

1. **An issue first**: look for a duplicate, then describe the intent (what the user gets, the error
   cases, the definition of done) with one of the forms (bug, feature, task or lot, feedback, fork change). A small
   fix can do without one (`Direct-PR: <reason>` in the PR).
2. **Claim the issue**: a comment whose first line is `/claim <agent-id>` (a human: your handle), followed by a 3 to
   5 bullet plan. Do not take over an issue that is already claimed.
3. **A branch** `<type>/<short-name>` (`lot`, `fix`, `feat`, `chore`, `docs`) from the up-to-date `master`; atomic
   commits, one per issue. `master` is the only long-lived branch.
4. **Local checks before pushing**:
   ```bash
   bash scripts/local-check.sh          # same steps as .github/workflows/ci.yml; INCOMPLETE means a tool is missing
   bash scripts/local-check.sh --quick  # only the steps whose paths changed
   ```
   The Node step needs Node `^24.15.0 || ^26.13.0` (`engines` in `package.json`, set by the Backstage release pinned in
   `backstage.json`): `yarn install --immutable && yarn tsc && yarn lint && yarn test --coverage && yarn build && yarn check:generated`,
   from the root.
   Yarn 4 does not enforce `engines`, so the root `preinstall` runs `scripts/check-node-version.cjs`; on an unsupported
   Node `yarn install` fails and prints its message in the terminal (`enableInlineBuilds: true` in `.yarnrc.yml`).
   The message comes after the dependency build output, just above the `YN0009` line.
   `node scripts/check-node-version.cjs` runs the same check alone (`local-check.sh` runs it before the install).

   The checks, in the order `.github/workflows/ci.yml` runs them (two Linux jobs, nothing on a draft; every step runs
   even if a previous one failed, so one run reports every finding; `local-check.sh` replays them and prints
   OK, FAILED or INCOMPLETE):

   | Job | Checks |
   |---|---|
   | `Repository checks` | markdownlint, actionlint, JSON validity of `.github/*.json`, README standard, diagrams up to date, relative links, genericity guard and its tests |
   | `Node (install, tsc, lint, test, build)` | Node version (`engines`), `yarn install --immutable` (fails if `yarn.lock` is stale, with the cache of `actions/setup-node`), `yarn tsc`, `yarn lint` (with the ADR 0001 import boundaries), `yarn test --coverage` against a PostgreSQL 16 service container (locally `scripts/with-test-postgres.sh` starts a throwaway cluster; without PostgreSQL 16 the step is INCOMPLETE), `yarn build`, `yarn check:generated`, the release tooling tests and the pack check of the four packages |

   `yarn check:generated` runs every root script named `check:generated:<name>`; registered: `check:generated:diagrams`
   (each `.svg` of `docs/diagrams/` is the stamped export of its `.excalidraw` scene; how to regenerate them:
   [docs/diagrams/README.md](docs/diagrams/README.md)).
   `harness.yml` holds a `security` job (SAST, dependency scan, secrets), on, and a `docs` job (zizmor, relative
   links, operator decisions, job timeouts), commented out today: CI checks the links, `local-check.sh` also the
   decisions and the timeouts. Every workflow pins its actions by full SHA, declares
   `permissions` and a `timeout-minutes` per job (`contents: read` only for these two jobs).
5. **A draft PR**, `Closes #n` per issue, what was verified, what was not. "Ready for review"
   when everything is done and reviewed: the CI does not run on a draft.
6. **Review**: a reviewer different from the author (a human, or another model for an agent). Answer every finding.

No Developer Certificate of Origin (DCO) sign-off is required. By contributing you agree that your contribution is
licensed under the [Apache License 2.0](LICENSE).

## Labels and triage

Every issue carries a type, a priority, a difficulty and a status (`status: needs-triage` until the maintainer sets
the others; then `status: ready`, `status: claimed`, `status: blocked`, `status: needs-decision`). Project labels say
where the work is: `area: common`, `area: node`, `area: backend`, `area: react`, `area: templates`, `area: docs`, `area: ci`.
Reports from forks carry `fork-change`.

## Lots and architecture decisions

Work is planned in lots ([docs/LOTS.md](docs/LOTS.md)): one `type: epic` issue per lot, sub-issues for the tasks. A
decision that is hard to reverse (a schema shape, a storage choice, an API contract) is recorded as an ADR
([docs/adr/README.md](docs/adr/README.md)) in the same PR.

## What a PR must keep true

- A change an adopter would notice in a published package adds a file to [`changelog.d/`](changelog.d/README.md)
  (releases: [docs/RELEASING.md](docs/RELEASING.md)).
- The tests pass, and each new test fails without the change.
- The exported API of the four packages, `templates/`, `HOW_TO_INTEGRATE.md` and `docs/iam-permissions.md` are a
  public contract: changes are backward compatible (new fields optional or with a default, no removed export without
  a deprecation) because four sibling plugins pin this repository by commit (SUITE.md §2).
- A change of `docs/suite/SUITE.md` is a change for the whole suite: an issue first, then the PR.
- The README stays up to date: badges, architecture diagram, progress table (`/readme-update`, or by hand).
- No secret, no personal data, no company name, project id or internal URL in the code, the tests, the logs, the
  examples or the PR.
- Never invent a Google Cloud, Backstage, GitLab, GitHub or Jira API, field or permission: cite the official documentation.

## Genericity: nothing company-specific

The repository is used as is by every adopter (`docs/DECISIONS.md` › `repo.genericity`): no real project id or number, organisation,
environment, host, URL, service account, e-mail, team or company name, in code, tests, fixtures, templates or docs.
Every such value is configuration, and examples use placeholders:

- angle-bracket tokens: `<gcp-project-id>`, `<gcp-project-number>`, `<org-id>`, `<folder-id>`, `<env-name>`,
  `<service-account-email>` (or `<service-account>@<gcp-project-id>.iam.gserviceaccount.com`), `<email>`, `<host>`;
- in workflows, inputs and variables: `${{ inputs.project_id }}`, `${{ vars.GCP_PROJECT_ID }}`;
- reserved domains and addresses: `example.com`, `example.org`, `example.net`, `*.example`, `*.test`, `*.invalid`,
  `localhost` (RFC 2606, RFC 6761), `192.0.2.0/24` (RFC 5737);
- synthetic fixture names: `demo-*` projects of the simulated resolver, `@example.com` principals.

`scripts/genericity-check.py` enforces it in CI and in `scripts/local-check.sh` (its own tests:
`python3 -m unittest discover -s scripts/tests`). Each finding prints `file:line`, the rule, the matched text and the
placeholder to use; replace the value. A value passes only when it is entirely placeholder: a URL host
`<env>.corp.net` or a project id `acme-${ENV}` still fails on its literal part. Only a legitimate exception (an
official documentation host cited as a source, a fixed public identifier) goes in `scripts/genericity-allowlist.txt`,
one line per exception:

```text
rule-id  path-glob  exact-text  # reason
url-host  docs/*  backstage.io  # Backstage official documentation
```

The rules are `sa-email`, `email`, `url-host`, `gcp-project-id`, `gcp-project-number`, `org-name` and `env-literal`
(environment names compared to literals in `plugins/*/src`); the script's header gives each one's scope and
sources. For `github.com` the text is `github.com/<owner>`: each owner is allowed on its own. An entry without a
reason, or one that no longer matches anything, fails the check. The vendored `.harness/` and Yarn release
(`.yarn/releases/`), the `.claude/` files `.harness/lock` lists, drawings, lockfiles and build output at the repository or package root are not scanned; the
summary lists them.

## Working in a fork

Changed a package, a template or the playbook in your fork? Open a **Fork change** issue here with the
intent, the change and the failure it answers, even if you do not plan a PR: it is triaged here and may be
backported. Coding agents in a fork do it for you, with your OK: see [AGENTS.md](AGENTS.md) › Working in a fork. The
maintainer finds them with `is:issue is:open "Fork change:" in:title`.

## Reading the project state

The labels say where each issue stands. The progress table of the [README](README.md#progress) gives the view per
lot; GitHub milestones, the view per version.

## Reporting a flaw

Never in a public issue: use the repository's Security tab, "Report a vulnerability" ([SECURITY.md](SECURITY.md)).
