# 0006 — Releases: one version, Yarn packs, npm publishes with trusted publishing, a small script instead of Changesets

**Status:** Proposed — 2026-12-23 (#102)

## Context

The packages go to npm for the first time, and five sibling repositories should release the same way. Facts, read
2026-12-23: trusted publishing needs npm 11.5.1 and Node 22.14 or later and a cloud-hosted runner, and adds provenance
for a public package of a public repository ([trusted publishers](https://docs.npmjs.com/trusted-publishers)); a
trusted publisher needs an existing package ([npm trust](https://docs.npmjs.com/cli/v11/commands/npm-trust)); Yarn
turns `workspace:^` into a version range and applies `publishConfig` when it packs
([workspaces](https://yarnpkg.com/features/workspaces#publishing-workspaces)), npm does not know `workspace:`.

## Options

1. **Changesets** (`@changesets/cli` 3.2.0). Known by many contributors, writes per-package changelogs, can open the
   version pull request. But with Yarn it publishes each package **from its directory** (`yarn npm publish`; its code
   refuses a tarball with Yarn), so what was checked is not what is sent, and the job holding the publishing right has
   to install the whole dependency tree. One more development dependency to budget, age-gate and audit in six
   repositories.
2. **`yarn npm publish` from a loop of our own.** No new dependency, same two drawbacks.
3. **Yarn packs, npm publishes the tarballs**, driven by a script without dependency.

## Decision

Option 3 (`scripts/release/`). One version for the four packages; `changelog.d/` entries, as the Belayline harness does;
`release.yml` started by hand, with a `pack` job without publishing right and a `publish` job behind the protected
environment `npm-publish` that installs nothing. Runbook: [docs/RELEASING.md](../RELEASING.md).

## First publication

A trusted publisher needs an existing package, so each package is first created by hand. Two ways:

- **Staged** (`npm stage publish`, [staged publishing](https://docs.npmjs.com/staged-publishing), npm 11.15 or later):
  documented for a package that does not exist. It creates a public placeholder `0.0.0-stage`; no code is public before
  a 2FA approval, and the staged version is rejected rather than approved. npm's pages do not say whether `npm trust`
  accepts the placeholder alone, nor whether it survives the rejection.
- **Bootstrap version**: a `X.Y.Z-bootstrap.0` pre-release published with 2FA, deprecated afterwards. Known to work, but
  leaves a public version with code.

The operator chose the staged way ([DECISIONS.md](../DECISIONS.md), `npm.first-publication`), tried first on one
package, with the bootstrap version as the fallback ([RELEASING.md §First publication](../RELEASING.md#first-publication)).

## Consequences

- The version pull request is made by running one command, not opened by a bot.
- The script is ours to maintain; its tests run a real `npm publish` against a local registry.
- Not yet proven, because nothing was published: the OIDC exchange and the provenance statement. The first real
  publication is the proof.
- The git dependency of [ADR 0004](0004-distribution-as-git-dependency.md) keeps working.
