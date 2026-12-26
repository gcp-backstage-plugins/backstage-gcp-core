# Releasing

The four packages share one version and are released together to npm under `@gcp-backstage`. A release is one reviewed
pull request (versions and changelog) and one approval (the publication). The publication uses npm
[trusted publishing](https://docs.npmjs.com/trusted-publishers): GitHub Actions proves who it is with OIDC, npm adds a
[provenance](https://docs.npmjs.com/generating-provenance-statements) statement, and no token is stored anywhere.
Design and alternatives: [ADR 0006](adr/0006-releases.md).

## Versions

- A pull request that an adopter would notice adds one file to [`changelog.d/`](../changelog.d/README.md).
- Before 1.0.0, a `breaking` entry moves the minor version (`0.3.x` to `0.4.0`); `feature` and `fix` move the patch,
  so that a `^0.3.0` range takes them. From 1.0.0 on, plain [semantic versioning](https://semver.org/).
- The **dist-tag** is typed at each publication. `latest` is what `yarn add <name>` installs; `next` is only installed
  when asked for.

## Dry run

It builds, packs and checks the tarballs, lists every file of each package, and publishes nothing:

```bash
node scripts/release/cli.cjs pack --out "$(mktemp -d)"
```

In GitHub: Actions, "Release", run with `dry_run` ticked (the default), from any branch; the tarballs are the
`packages` artifact of the run. The pack check also runs in CI. It refuses a test or fixture file, a file outside the
allow-list (`dist/`, `README.md`, `LICENSE`, `NOTICE`, `package.json`, the declared configuration schema, and the
other files and directories `files` names, such as `migrations/`; never `src/`). In those, only JavaScript,
declarations and data files pass: no dotfile, key, secret or token file, TypeScript source, `test/` or `fixtures/`
directory. It also refuses an
unresolved `workspace:` range, a missing entry point, an absolute path, and an import in `dist/` (code or declarations)
of a package that `package.json` does not declare as a dependency.

## Settings, once

Only the operator can make these.

1. **npm**: two-factor authentication on the account; the account may publish in the `gcp-backstage` organization.
2. **GitHub environment** `npm-publish`: the operator approves each publication, from `master` only. Without it, GitHub
   would create an unprotected environment at the first run
   ([managing environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments));
   the workflow checks it before building. As a repository admin:

   ```bash
   gh api -X PUT repos/gcp-backstage-plugins/backstage-gcp-core/environments/npm-publish --input - <<JSON
   {
     "prevent_self_review": false,
     "reviewers": [{ "type": "User", "id": $(gh api user --jq .id) }],
     "deployment_branch_policy": { "protected_branches": false, "custom_branch_policies": true }
   }
   JSON
   gh api repos/gcp-backstage-plugins/backstage-gcp-core/environments/npm-publish/deployment-branch-policies --jq '.branch_policies[].name'
   ```

   The second command lists the branches already allowed. Only if `master` is not listed:

   ```bash
   gh api -X POST repos/gcp-backstage-plugins/backstage-gcp-core/environments/npm-publish/deployment-branch-policies -f name=master -f type=branch
   ```

   Check:

   ```bash
   gh api repos/gcp-backstage-plugins/backstage-gcp-core/environments/npm-publish --jq '[.protection_rules[].type], .deployment_branch_policy'
   ```

   You must see `required_reviewers` in the first answer and `"custom_branch_policies": true` in the second. Then, in
   Settings, Environments, `npm-publish`, untick "Allow administrators to bypass configured protection rules" (again if
   you ran the first command again).

No GitHub Actions permission to create pull requests is needed.

## First publication

npm accepts a trusted publisher only for a package that already exists
([`npm trust`](https://docs.npmjs.com/cli/v11/commands/npm-trust), "Package must exist"). Two ways to create the four
packages by hand, with 2FA; either way the first real version then goes through the workflow and has provenance like
every later one. A new trusted publisher **expires after 2 days** without a successful publication: do the steps in one
sitting.

| | Staged (recommended, try first) | Bootstrap (fallback) |
|---|---|---|
| What becomes public before the first real version | a placeholder `0.0.0-stage`, no code | a `X.Y.Z-bootstrap.0` pre-release with the code |
| 2FA | to reject the staged version and to set the trusted publisher | at each `npm publish` and to set the trusted publisher |
| Proven by npm's documentation | creating a new package; the rest [is not said](#what-npms-pages-do-not-say) | yes |

Before you start:

- The commands run as they are in zsh and bash. Copy one block at a time, add nothing to it (no pipe, no redirection:
  npm asks for 2FA only when it holds the terminal).
- **Stop** at the first error or `STOP` line, and do not go on to the next step. Once the cause is fixed, run the same
  block again; each step says when something else is needed.
- Before anything that cannot be undone, the command lists what it will do, the registry and the npm account, then asks
  `Type yes to go on:`. Read the list; type `yes`, or anything else to stop with nothing done.
- The registry may take a few minutes to show a change. When a command says that something does not show yet, wait five
  minutes and run it again; do not conclude that it is gone, or done.
- If a command says that npm does not say who is signed in, or npm answers `E401` or `ENEEDAUTH`: run step 4 again,
  then the block.
- npm warns about an `Unknown publishConfig config` when it sends a package: expected.
- Everything is kept in `~/gcp-core-release`: the clone (`repo`), the npm of this publication (`npm`), the tarballs
  (`packed`) and `trusted.txt`, the packages noted as having their trusted publisher (always compared with what npm
  lists). Do not delete it before step 12. A new terminal loses nothing.
- Merge nothing else into `master` between step 2 and step 11.

### Prepare (both ways)

1. Check the tools and clone. Node must be 24.15 or later; `gh` must be signed in. `npm stage` and `npm trust` need
   npm 11.15 or later: it is installed in the folder of this publication, not globally, so it needs no other rights.

   ```bash
   node -v
   gh auth status
   mkdir -p "$HOME/gcp-core-release" &&
   npm install --prefix "$HOME/gcp-core-release/npm" 'npm@^11.15.0'
   "$HOME/gcp-core-release/npm/node_modules/.bin/npm" -v
   "$HOME/gcp-core-release/npm/node_modules/.bin/npm" config get registry
   "$HOME/gcp-core-release/npm/node_modules/.bin/npm" config get @gcp-backstage:registry
   ```

   You must see `v24.`, a signed-in account, npm `11.15` or later, `https://registry.npmjs.org/`, then `undefined`.

   ```bash
   git clone https://github.com/gcp-backstage-plugins/backstage-gcp-core.git "$HOME/gcp-core-release/repo"
   ```

   If it says the folder `repo` already exists, the clone is done: go on.

2. Make the release pull request.

   ```bash
   cd "$HOME/gcp-core-release/repo" &&
   git switch -c chore/release &&
   node scripts/release/cli.cjs version
   ```

   You must see the old and the new version, and the four packages. Run again: `already exists` means
   `git switch chore/release` then the `version` command alone; `nothing to release` means it is done.

   ```bash
   cd "$HOME/gcp-core-release/repo" &&
   git add -A &&
   git commit -m "chore(release): version the packages"
   ```

   ```bash
   cd "$HOME/gcp-core-release/repo" &&
   git push -u origin chore/release &&
   gh pr create --base master --head chore/release --title "chore(release): version the packages" --body "Direct-PR: release pull request (docs/RELEASING.md)."
   ```

   Have it reviewed, wait for green checks, merge it on GitHub.

3. Pack from the merged `master`. This is the dry run: read the file lists.

   ```bash
   cd "$HOME/gcp-core-release/repo" &&
   git switch master &&
   git pull --ff-only &&
   node "$(sed -n 's/^yarnPath: *//p' .yarnrc.yml)" install --immutable &&
   node scripts/release/cli.cjs pack --out ../packed --prerelease bootstrap.0
   ```

   You must see the new version followed by `-bootstrap.0`, four file lists, then
   `Pack check: OK. Nothing was published.` If it stopped before that line, run this, then the block above again:

   ```bash
   cd "$HOME/gcp-core-release/repo" &&
   git restore plugins &&
   git clean -fd plugins &&
   rm -rf ../packed
   ```

4. Sign in to npm.

   ```bash
   "$HOME/gcp-core-release/npm/node_modules/.bin/npm" login &&
   "$HOME/gcp-core-release/npm/node_modules/.bin/npm" whoami
   ```

   You must see your npm user name.

### Staged way

[Staged publishing](https://docs.npmjs.com/staged-publishing) of a package that does not exist creates it with the
public placeholder `0.0.0-stage`; the staged files stay private until a 2FA approval. **Never approve** a staged
version: it only serves to create the package. Try it on `common` alone, and go on only if every check passes.

5. Stage.

   ```bash
   cd "$HOME/gcp-core-release/repo" &&
   node scripts/release/first.cjs stage common
   ```

   Type `yes` when asked. You must see `versions: 0.0.0-stage;` and a line `staged:` with the bootstrap version.

6. Reject what is staged, and check that the package stays.

   ```bash
   cd "$HOME/gcp-core-release/repo" &&
   node scripts/release/first.cjs reject common
   ```

   You must see `has been rejected`, then `versions: 0.0.0-stage;`.

7. Give it its trusted publisher. The command asks for `yes`, then npm shows the settings and asks
   `Do you want to proceed? (y/N)`: check the file `release.yml`, the repository, the environment `npm-publish`, the
   permission `publish`, then type `y` (Enter alone means no). If npm cannot list the existing publishers without 2FA,
   the command shows npm's list and asks what it holds: for a package never configured, it is empty, so type `no`.

   ```bash
   cd "$HOME/gcp-core-release/repo" &&
   node scripts/release/first.cjs trust common
   ```

   You must see `Trust configuration created successfully`, then `Trusted publisher recorded for:` with `common`.

8. All three worked: the same for the three other packages, one block at a time, with the same checks.

   ```bash
   cd "$HOME/gcp-core-release/repo" &&
   node scripts/release/first.cjs stage node &&
   node scripts/release/first.cjs reject node &&
   node scripts/release/first.cjs trust node
   ```

   ```bash
   cd "$HOME/gcp-core-release/repo" &&
   node scripts/release/first.cjs stage backend &&
   node scripts/release/first.cjs reject backend &&
   node scripts/release/first.cjs trust backend
   ```

   ```bash
   cd "$HOME/gcp-core-release/repo" &&
   node scripts/release/first.cjs stage react &&
   node scripts/release/first.cjs reject react &&
   node scripts/release/first.cjs trust react
   ```

   Then go to step 11. If npm refused a step, showed something else than expected, or a package disappeared: run
   `node scripts/release/first.cjs reject` with the name of that package, so that nothing stays staged, and take the
   bootstrap way. It leaves out the packages that have their trusted publisher.

### Bootstrap way (fallback)

A publication cannot be undone.

9. Publish the bootstrap pre-release of the packages that need it, dependencies first. Try it on `common` alone:

   ```bash
   cd "$HOME/gcp-core-release/repo" &&
   node scripts/release/first.cjs bootstrap common
   ```

   You must see the list, `common` and no other package, type `yes`, then `published` (or `skipped`). Check its page on
   npmjs.com. Then the others:

   ```bash
   cd "$HOME/gcp-core-release/repo" &&
   node scripts/release/first.cjs bootstrap
   ```

   You must see, for each of the four packages, `published` or `skipped`. After a failure, run it again: what the
   registry holds is not sent twice. Only if npm says that the version number cannot be published because it was staged
   before, pack the next number and publish from that directory:

   ```bash
   cd "$HOME/gcp-core-release/repo" &&
   node scripts/release/cli.cjs pack --out ../packed-1 --prerelease bootstrap.1
   ```

   You must see `Pack check: OK. Nothing was published.` If it stopped before that line, run this, then the block above
   again:

   ```bash
   cd "$HOME/gcp-core-release/repo" &&
   git restore plugins &&
   git clean -fd plugins &&
   rm -rf ../packed-1
   ```

   Then:

   ```bash
   cd "$HOME/gcp-core-release/repo" &&
   node scripts/release/first.cjs bootstrap --dir ../packed-1
   ```

10. Give each package that has none its trusted publisher, with the checks of step 7 for each.

    ```bash
    cd "$HOME/gcp-core-release/repo" &&
    node scripts/release/first.cjs trust
    ```

    You must see all four names after `Trusted publisher recorded for:`. A name there was listed by npm, or noted by
    you: **listed does not mean still valid**, since npm may still list one that has expired (2 days without a
    publication). Do step 11 in the same sitting; if more than 2 days passed, see
    [A trusted publisher that is wrong or expired](#a-trusted-publisher-that-is-wrong-or-expired). On npmjs.com instead: package, Settings,
    Trusted publishing, GitHub Actions; organization `gcp-backstage-plugins`, repository `backstage-gcp-core`, workflow
    `release.yml`, environment `npm-publish`, and allow `npm publish` (the website only allows staged publishing by
    default), then `node scripts/release/first.cjs trusted` with the name of the package, then the block above, which
    compares it with what npm lists. npm does not check these values when saving: a typo of yours only shows at the
    publication.

### Then, either way

11. Publish the real version through the workflow. npm may have set `latest` on the placeholder or the bootstrap
    version when it created the package; this moves it. CI must have passed on `master`:

    ```bash
    cd "$HOME/gcp-core-release/repo" &&
    git switch master &&
    git pull --ff-only &&
    gh run list --workflow ci.yml --commit "$(git rev-parse HEAD)"
    ```

    You must see `completed` and `success` ([A release](#a-release), step 2, otherwise). Then, **once**:

    ```bash
    gh workflow run release.yml --repo gcp-backstage-plugins/backstage-gcp-core --ref master -f dry_run=false -f dist_tag=latest
    ```

    Open [the workflow's runs](https://github.com/gcp-backstage-plugins/backstage-gcp-core/actions/workflows/release.yml),
    then [A release](#a-release), step 3. The `publish` job must end with four lines `published`. Otherwise:
    [If a publication fails](#if-a-publication-fails).

12. Verify.

    ```bash
    cd "$HOME/gcp-core-release/repo" &&
    node scripts/release/first.cjs show
    ```

    Each package must show the real version, `"latest"` naming it, and `trusted publisher: listed by npm` (or npm's
    own list, to read, when npm asks for 2FA to give it). **Listed does not mean still valid**: a publication through
    the workflow is what proves it. If one is refused, see
    [A trusted publisher that is wrong or expired](#a-trusted-publisher-that-is-wrong-or-expired). Its page on npmjs.com shows the provenance. If you took the
    bootstrap way, even for one package, retire its versions:

    ```bash
    cd "$HOME/gcp-core-release/repo" &&
    node scripts/release/first.cjs retire
    ```

    Type `yes` after reading the list. You must see every `-bootstrap` version followed by `(deprecated)`, and no
    `bootstrap` dist-tag.

13. Close the door: on each of the four packages, Settings, Publishing access, "Require two-factor authentication and
    disallow tokens". Then sign out:

    ```bash
    "$HOME/gcp-core-release/npm/node_modules/.bin/npm" logout
    ```

### What npm's pages do not say

Read 2026-12-24 in npm's [staged publishing](https://docs.npmjs.com/staged-publishing) and
[`npm stage`](https://docs.npmjs.com/cli/v11/commands/npm-stage) pages. None of this is stated there; the trial on one
package answers it:

- whether `npm trust` accepts a package that only holds the `0.0.0-stage` placeholder;
- whether rejecting the only staged version leaves the package and its placeholder in place;
- which dist-tags the placeholder gets, and whether it can be deprecated or removed;
- whether a version number that was staged and rejected can then be published with `npm publish`.

## A release

1. On a branch from `master`: `node scripts/release/cli.cjs version`. It sets the next version in the four packages,
   writes the section of [CHANGELOG.md](../CHANGELOG.md) and removes the files of `changelog.d/`. Open the pull request,
   have it reviewed, merge it.
2. Wait for CI to pass on `master`. A merge commit that carries `[skip ci]` has no CI run, and the workflow refuses
   it: start one with `gh workflow run ci.yml --ref master` and wait for it. Then:

   ```bash
   gh workflow run release.yml --ref master -f dry_run=false -f dist_tag=latest
   ```

3. Read the file lists of the "Pack and check" job, then approve the `npm-publish` environment. The job publishes
   `-common`, `-node`, `-backend` and `-react`, dependencies first.

No tag and no GitHub release are created: the provenance statement names the commit.

## What stops an unwanted publication

| Attempt | Stopped by |
|---|---|
| `npm publish` or `yarn npm publish` in a package directory | `prepublishOnly` and `prepublish` of each package (a mistake guard: scripts can be skipped) |
| A pull request, a branch | the `publish` job runs on `master` only; the environment only accepts `master` |
| A fork, another workflow or repository | npm only accepts the OIDC token of this repository, `release.yml`, `npm-publish` |
| A stolen npm token | publishing access "disallow tokens" (step 13 above) |
| The workflow run by mistake | `dry_run` is ticked by default; a real run waits for the approval |
| Unfinished release | the publication refuses pending `changelog.d/` files and a version without changelog section |
| An old run approved late | the publication refuses to move a dist-tag to a lower version, and sends nothing |
| A version already published under `next`, run again with `latest` | nothing is sent and the run is green, but **the dist-tag does not move** (the table says so): `npm dist-tag add <name>@<version> latest`, with 2FA |

`package.json` of the packages is not marked `private`: `npm publish` of the packed tarball would be refused too.

## If a publication fails

The job stops at the first failure and writes a table: `published`, `already-published`, `failed`, `not-attempted`.
Packages published before the failure stay; because dependencies go first, each of them installs.

- Fix the cause (settings, npm outage), then **Re-run failed jobs** on the same run, within 7 days: it sends the same
  tarballs, skips what the registry already holds and publishes the rest. Nothing is ever sent twice.
- If a later version was released meanwhile, the re-run is refused: it would move the dist-tag back. Leave it; the
  later version replaces it. A fix for an older line goes out under its own dist-tag, for example `maintenance`.
- After a change in the code, or a new run that says a version is "already on the registry with other content":
  nothing was published by that run. Release a new patch version. A version number can never be reused, even after an
  unpublish ([npm publish](https://docs.npmjs.com/cli/v11/commands/npm-publish)).
- `ENEEDAUTH` or "Unable to authenticate": the trusted publisher of that package is wrong or has expired: below.

### A trusted publisher that is wrong or expired

One package at a time; `common` here, for another change the line `p=common`. See what npm holds (the first block
needs the npm of step 1, and a login: step 4):

```bash
cd "$HOME/gcp-core-release/repo" &&
p=common &&
"$HOME/gcp-core-release/npm/node_modules/.bin/npm" trust list "@gcp-backstage/backstage-plugin-gcp-core-$p"
```

If it lists a publisher, revoke it: the block asks for the `id` shown above.

```bash
cd "$HOME/gcp-core-release/repo" &&
p=common &&
n="@gcp-backstage/backstage-plugin-gcp-core-$p" &&
printf 'id to revoke: ' &&
read -r id &&
"$HOME/gcp-core-release/npm/node_modules/.bin/npm" trust revoke "$n" --id "$id"
```

Then forget what was noted and configure it again (the checks of step 7):

```bash
cd "$HOME/gcp-core-release/repo" &&
p=common &&
node scripts/release/first.cjs forget "$p" &&
node scripts/release/first.cjs trust "$p"
```

Then publish as above (re-run of the failed jobs).

## What someone installing from npm gets

- The ranges written in each `package.json`, resolved in their own tree. The root `resolutions` of this repository
  (security floors such as `ws` or `tar`) do **not** travel with the packages: an adopter's own tree decides.
- `-node` asks for `ldapts@^9.3.11`, published on 2026-12-22: an installer that holds back versions younger than N days
  refuses it until it is old enough. The exception in [`.yarnrc.yml`](../.yarnrc.yml) only concerns this repository.
- Moving from the git pin: [HOW_TO_INTEGRATE.md](../HOW_TO_INTEGRATE.md#from-the-git-pin-to-npm).

## Using this in another repository of the suite

Copy `scripts/release/` and `.github/workflows/release.yml`; nothing in them names this repository (the checks of
`release.test.cjs` read the packages found under `plugins/`). Each repository needs: `plugins/*` workspaces with one
version, the Yarn release of `yarnPath`, a `ci.yml` workflow that can be started by hand (`workflow_dispatch`), `changelog.d/`, `CHANGELOG.md`, and in each package
`README.md`, `LICENSE`, `NOTICE`, `repository`, `homepage`, `bugs`, `publishConfig.access`, a `prepack` that builds, the
two `prepublish` scripts, and a `files` list (`dist`, `NOTICE`, and what else it ships): the `-common` packages too,
without it their sources are packed and refused. Remove `private: true` from every package to publish: it hides the package from the tool,
silently. Dependencies on another repository of the suite must be npm ranges, not git pins: the pack check refuses
those. Then the same settings and first publication, with its own names.
