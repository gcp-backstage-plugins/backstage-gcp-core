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
allow-list (`dist/`, `README.md`, `LICENSE`, `NOTICE`, `package.json`, the declared configuration schema), an
unresolved `workspace:` range, a missing entry point and an absolute path.

## Settings, once

Only the operator can make these.

1. **npm**: two-factor authentication on the account; the account may publish in the `gcp-backstage` organization.
2. **GitHub environment** `npm-publish`: the operator approves each publication, from `master` only. Without it, GitHub
   would create an unprotected environment at the first run
   ([managing environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments));
   the workflow checks it before building. As a repository admin:

   ```bash
   REPO=gcp-backstage-plugins/backstage-gcp-core
   gh api -X PUT "repos/$REPO/environments/npm-publish" --input - <<JSON
   {
     "prevent_self_review": false,
     "reviewers": [{ "type": "User", "id": $(gh api user --jq .id) }],
     "deployment_branch_policy": { "protected_branches": false, "custom_branch_policies": true }
   }
   JSON
   gh api -X POST "repos/$REPO/environments/npm-publish/deployment-branch-policies" -f name=master -f type=branch
   ```

   Then, in Settings, Environments, `npm-publish`, untick "Allow administrators to bypass configured protection rules".

No GitHub Actions permission to create pull requests is needed.

## First publication

npm accepts a trusted publisher only for a package that already exists
([`npm trust`](https://docs.npmjs.com/cli/v11/commands/npm-trust), "Package must exist"). The first version of each
package is therefore published by hand, with 2FA, as a throwaway **bootstrap** pre-release. The first real version then
goes through the workflow and has provenance like every later one. A new trusted publisher **expires after 2 days**
without a successful publication: do steps 3 to 5 in one sitting.

1. Merge the release pull request (see [A release](#a-release)), so that `master` holds the version to publish.
2. Run the dry run on `master` and read the file lists.
3. Publish the bootstrap version from a fresh clone of `master` (Node 24; `npm trust` below needs npm 11.15 or later,
   `npm install -g npm@^11.15.0`):

   ```bash
   git clone https://github.com/gcp-backstage-plugins/backstage-gcp-core.git && cd backstage-gcp-core
   yarn install --immutable
   OUT=$(mktemp -d)
   node scripts/release/cli.cjs pack --out "$OUT" --prerelease bootstrap.0
   npm login
   for f in $(jq -r '.packages[].file' "$OUT/release-manifest.json"); do
     npm publish "$OUT/$f" --access public --tag bootstrap || break
   done
   ```

   If one fails, run the loop again for the files not yet published.
4. Give each package its trusted publisher. `--allow-publish` matters: without it a new configuration only allows
   staged publishing.

   ```bash
   for p in common node backend react; do
     npm trust github "@gcp-backstage/backstage-plugin-gcp-core-$p" --file release.yml \
       --repository gcp-backstage-plugins/backstage-gcp-core --environment npm-publish --allow-publish
     sleep 2
   done
   ```

   On npmjs.com instead: package, Settings, Trusted publishing, GitHub Actions; organization `gcp-backstage-plugins`,
   repository `backstage-gcp-core`, workflow `release.yml`, environment `npm-publish`, allow `npm publish`. npm does not
   check these values when saving: a typo only shows at the publication.
5. Publish the real version, as in [A release](#a-release), with the dist-tag `latest`. npm may have set `latest` on the
   bootstrap version when it created the package; this moves it.
6. Verify and close the door:

   ```bash
   for p in common node backend react; do
     n=@gcp-backstage/backstage-plugin-gcp-core-$p
     npm view "$n" dist-tags
     npm deprecate "$n@<version>-bootstrap.0" "Bootstrap publication, do not use"
     npm dist-tag rm "$n" bootstrap
   done
   ```

   On each package: Settings, Publishing access, "Require two-factor authentication and disallow tokens". The package
   page shows the provenance of the real version.

## A release

1. On a branch from `master`: `node scripts/release/cli.cjs version`. It sets the next version in the four packages,
   writes the section of [CHANGELOG.md](../CHANGELOG.md) and removes the files of `changelog.d/`. Open the pull request,
   have it reviewed, merge it.
2. Wait for CI to pass on `master`, then:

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
| A stolen npm token | publishing access "disallow tokens" (step 6 above) |
| The workflow run by mistake | `dry_run` is ticked by default; a real run waits for the approval |
| Unfinished release | the publication refuses pending `changelog.d/` files and a version without changelog section |

`package.json` of the packages is not marked `private`: `npm publish` of the packed tarball would be refused too.

## If a publication fails

The job stops at the first failure and writes a table: `published`, `already-published`, `failed`, `not-attempted`.
Packages published before the failure stay; because dependencies go first, each of them installs.

- Fix the cause (settings, npm outage), then **Re-run failed jobs** on the same run, within 7 days: it sends the same
  tarballs, skips what the registry already holds and publishes the rest. Nothing is ever sent twice.
- After a change in the code, or a new run that says a version is "already on the registry with other content":
  nothing was published by that run. Release a new patch version. A version number can never be reused, even after an
  unpublish ([npm publish](https://docs.npmjs.com/cli/v11/commands/npm-publish)).
- `ENEEDAUTH` or "Unable to authenticate": compare the trusted publisher of that package with step 4, or recreate it if
  it expired.

## What someone installing from npm gets

- The ranges written in each `package.json`, resolved in their own tree. The root `resolutions` of this repository
  (security floors such as `ws` or `tar`) do **not** travel with the packages: an adopter's own tree decides.
- `-node` asks for `ldapts@^9.3.11`, published on 2026-12-22: an installer that holds back versions younger than N days
  refuses it until it is old enough. The exception in [`.yarnrc.yml`](../.yarnrc.yml) only concerns this repository.
- Moving from the git pin: [HOW_TO_INTEGRATE.md](../HOW_TO_INTEGRATE.md#from-the-git-pin-to-npm).

## Using this in another repository of the suite

Copy `scripts/release/` and `.github/workflows/release.yml`; nothing in them names this repository (the checks of
`release.test.cjs` read the packages found under `plugins/`). Each repository needs: `plugins/*` workspaces with one
version, the Yarn release of `yarnPath`, a `ci.yml` workflow, `changelog.d/`, `CHANGELOG.md`, and in each package
`README.md`, `LICENSE`, `NOTICE`, `repository`, `homepage`, `bugs`, `publishConfig.access`, a `prepack` that builds, and
the two `prepublish` scripts. Then the same settings and first publication, with its own names.
