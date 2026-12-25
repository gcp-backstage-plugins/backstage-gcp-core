# How to integrate gcp-core into your Backstage

**For the person or the coding agent installing gcp-core in a company's Backstage.** You install, you do not change
gcp-core: anything that does not fit is reported upstream first (step 7). gcp-core is usually installed because a
plugin of the suite (`gca-license-manager`, `looker-core-admin`, `gcp-spend-protection`, `gcp-api-allowlist`) needs it;
that plugin's own `HOW_TO_INTEGRATE.md` links here for the shared part.

Each step lists what to **stop and ask** the operator. Never guess a project id, a folder, a service account, a group
address or a permission; never put a credential in a file, a PR or a log.

## 0. Prerequisites

- Backstage on the **New Backend System** (`createBackend` in `packages/backend/src/index.ts`), release 1.57 or
  compatible (`backstage.json` of this repository gives the release it is built against), Node 24 or 26, PostgreSQL.
- Until npm publication: Yarn 4 in the adopter repository, which consumes the packages as git dependencies (step 3).

## 1. Inspect

Collect, without changing anything:

| What | Where to look | Stop and ask if |
|---|---|---|
| Backstage release and backend system | `backstage.json`, `packages/backend/src/index.ts` | The backend is the legacy system (`createServiceBuilder`, `createRouter` wiring) |
| How users and groups reach the catalog, and whether user entities carry `spec.profile.email` | catalog providers in `app-config.yaml` | Users have no e-mail in the catalog (the suite's identity key, SUITE.md §5) |
| The GCP perimeter: organization, folders or projects the suite may see | the operator, the IaC of the landing zone | Nobody can name the perimeter: `scopeFolders` / `scopeProjects` must not stay empty in production by default |
| Who may configure a project: IAM roles, Cloud Identity group naming, catalog ownership | IAM policies, group naming convention, catalog annotations `gcp.cloud.google.com/project-id` | The rule is not written anywhere (an access rule is a decision of the operator) |
| The backend identity and how it authenticates (WIF, attached service account) | deployment manifests | The backend uses a JSON key: stop, gcp-core supports ADC only |
| ITSM (Jira Data Center or Cloud, GitLab, GitHub, webhook) and Git hosting for GitOps | the operator | Required by the suite plugin you install but no service account token can be provided |

## 2. Configure

Copy the `gcpCore` block of [`templates/app-config.example.yaml`](templates/app-config.example.yaml) into the
adopter's `app-config.production.yaml` (GitOps). Keep `shadowMode: true` for the first period. Set every `mode`
explicitly: in production a missing mode stops the backend at start (ADR 0005). Secrets go in environment variables.

Choosing `accessResolver.mode` (one, or several in `composite`: a project gets the highest level any of them gives):

| Mode | Levels come from | Needs |
|---|---|---|
| `gcp-iam` | IAM bindings of the user and their groups on projects, ancestor folders and the organization (`gcpIam.readRoles`, `configureRoles`; `platformAdminGroups` = `admin` everywhere; conditional bindings are ignored) | `gcpIam.searchScope`, Cloud Asset viewer and browser on it |
| `cloud-identity-group` | Group naming (`groupPattern.configurePattern` / `readPattern`, `{project}` = project id) and explicit `groupPattern.mappings` (projects or folders) | browser on the scope; Cloud Identity group reads when `expandGroups` is true |
| `backstage-catalog` | `spec.owner` of entities of `catalog.kinds` (default `Resource`) annotated `gcp.cloud.google.com/project-id` (several ids: comma-separated) gets `catalog.ownerLevel` (default `read`); others get `catalog.othersLevel` (default `none`); ids outside the inventory are ignored. Whoever can register an entity of these kinds can claim a project: allow those kinds only from trusted locations (catalog rules) | catalog ownership kept up to date, catalog rules restricting the kinds |

Group membership is proven by Cloud Identity only. The e-mails of the user's catalog Group entities count only with
`accessResolver.trustCatalogGroups: true`; set it only if nobody but your organization sync can create or edit
Group entities (catalog rules), typically together with `expandGroups: false`.

With `clients.mode: google` the project inventory is read from Resource Manager (`inventory.*`); a project the
backend identity cannot see is never listed.

Stop and ask: the perimeter (`scopeFolders`, `scopeProjects`), the access rule (`accessResolver`), the quota project.

## 3. Install the packages

Until npm publication (D5), in the adopter's backend and app packages, and the **same spec in the root
`resolutions`** for every gcp-core package used, directly or transitively (ADR 0004):

```json
"@gcp-backstage/backstage-plugin-gcp-core-node": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-node&commit=<sha>"
```

Use the commit pinned by the suite plugin you install; alone, the one of [README › Install](README.md#install).

### From the git pin to npm

Only once the packages are on npm (check `npm view @gcp-backstage/backstage-plugin-gcp-core-node versions`; until then
keep the pin). In one pull request:

1. In each `package.json` that names a gcp-core package, replace the git spec with a range:
   `"@gcp-backstage/backstage-plugin-gcp-core-node": "^<version>"`. Move all gcp-core packages together.
2. Remove the gcp-core entries from the root `resolutions`. Keep them while a suite plugin you install still declares a
   git spec: without them Yarn would install a second copy of gcp-core for that plugin. In that case point them at the
   npm range instead of the commit, and remove them once every plugin has moved.
3. `yarn install`, then `yarn why @gcp-backstage/backstage-plugin-gcp-core-node`: one version, from npm.

Before 1.0.0, `^0.3.0` takes `0.3.x` and not `0.4.0`: a new minor version is a change to read in the
[changelog](CHANGELOG.md) and to take on purpose. Release process: [docs/RELEASING.md](docs/RELEASING.md).

**Screens.** The suite's frontend packages are built on [`@backstage/ui`](https://ui.backstage.io), a peer dependency
of `gcp-core-react` (`^0.20.0`, the version of Backstage 1.57.4): the app provides the one copy. In both frontend
systems (new and legacy), an app created with `@backstage/create-app` for that release already has the two lines
below; an older or hand-made app adds them, otherwise the screens render without colours or spacing:

```jsonc
// packages/app/package.json
"dependencies": { "@backstage/ui": "^0.20.0" }
```

```ts
// packages/app/src/index.tsx: the design tokens and base styles, once, for the whole app
import '@backstage/ui/css/styles.css';
```

Neither `createApp` imports that style sheet for you. The app's theme sets light or dark for it
(`data-theme-mode`); nothing else is to be wired. To restyle the suite alone, the CSS variables `--gcp-suite-*`
still win over the library's tokens (`--gcp-suite-rag-<status>`, `--gcp-suite-accent`, `--gcp-suite-kpi-accent`): check
the contrast of what you set.

## 4. Grant read-only IAM

Apply [`templates/terraform/`](templates/terraform/main.tf) (variables: backend service account, quota project,
organization or folders) through the adopter's IaC, with the CI templates of [`templates/ci/`](templates/ci/README.md)
(GitLab or GitHub, keyless). Every permission and why: [`docs/iam-permissions.md`](docs/iam-permissions.md).

Stop and ask: who applies IAM changes (the person installing usually cannot), and the Cloud Identity admin setting
for group reads.

## 5. Wire

- Backend: [`templates/backend-wiring.ts`](templates/backend-wiring.ts). The service needs no registration; add the
  optional `gcp-core-backend` plugin if a suite plugin uses the shared project picker. Replace a part (internal CMDB
  resolver, in-house ITSM) with `gcpCoreServiceFactory({ overrides })`, never by forking (ADR 0003).
- Integrations, each chosen by its `mode` (example: [`templates/app-config.example.yaml`](templates/app-config.example.yaml)):
  - Call telemetry: every outbound call of gcp-core is recorded (target, operation, origin, duration, outcome; no
    payload) in memory with the 10-day retention, purged every 6 hours. To keep it in PostgreSQL, pass
    `overrides.telemetry: createDatabaseTelemetryRecorder({ knex, table: '<prefix>_call_telemetry' })`.
  - One direct membership: `gcpCore.clients.cloudIdentityGroups.lookupMember(group, account)` answers `member`,
    `absent` or `unknown` (`reason`: `denied`, `group_not_found`, `unconfirmed`, `expired`, `unavailable`,
    `unreadable`) with at most three reads. A 401 or 403 is `unknown` (Cloud Identity can answer 403 for what does not
    exist too). `absent` needs a 404 on the look-up and one page of the group (1,000 members) that does not hold the
    account: in a larger group a non-member is always `unknown`, and the plugin lists the group if it must know. A
    plugin treats `unknown` as no answer, and does not take something away from a person on `absent` alone: an account
    asked by an alias, or added a moment before, may read `absent`. Check on a real test group what Google answers for a
    non-member and for an alias: neither is documented. A client you override has the method only if you write it.
  - Audit of gcp-core's own writes (ITSM ticket, notification, GitOps change request, and the write methods of
    `gcpCore.clients`: Cloud Identity `addMember` / `removeMember`, Service Usage `enableService` / `disableService`; SUITE.md §5): every write
    and every shadow skip goes through `shadowWrite()`, and is audited only when you pass an audit log as
    `overrides.audit`. The service lives in the root context and has no plugin database, so without it these writes
    are logged but not audited, and the backend warns at start (`no overrides.audit`). Pass any `AuditLog`: the
    PostgreSQL one is `createDatabaseAuditLog({ knex, table: 'gcp_core_audit_log' })`, after
    `ensureAuditLogTable(knex, 'gcp_core_audit_log')`, on a Knex instance your backend owns (for example built with
    the `knex` package from `backend.database`), or your own adapter to a SIEM. The row's `details.outcome` is what
    the provider did: `executed`, `failed` (with `details.error`), `skipped`, `no_change` or `shadow_skip`. An audit
    failure never makes an ITSM hook or a notification throw: the result carries the warning `audit row not stored`.
    A direct call to a client write in shadow mode sends no request, is audited as `shadow_skip` (actor
    `system:gcp-core`) and returns nothing (Service Usage returns `operations/shadow-skip`, `done: true`). A
    plugin that already wraps the call in `shadowWrite()` keeps its own single audit entry: with `gcpCore.shadowMode`
    off, gcp-core does not record a second one inside it. **Fail closed on mixed settings**: with `gcpCore.shadowMode`
    on, a client write is never sent, even inside a plugin's `shadowWrite()` whose own shadow mode is off; gcp-core
    refuses it with a `CONFIG_INVALID` error (a warning is logged, the plugin's audit row says `failed`). Keep the two
    switches aligned: turn shadow mode off in gcp-core and in the plugin together.
    **Compatibility**: a plugin that wraps a client write in its own `shadowWrite()` needs gcp-core-node 0.2.0 or later (the merge of PR #74, closing #71; SUITE.md §5).
    Sibling plugins pin a commit (ADR 0004): check that a pinned commit is at or after that merge with `git merge-base
    --is-ancestor <merge-sha-of-#74> <pinned-sha>` in a clone of gcp-core (exit 0 means yes), or read the installed
    version (`yarn why @gcp-backstage/backstage-plugin-gcp-core-node`, 0.2.0 from that merge on). With an older gcp-core-node in the plugin, gcp-core cannot tell
    the call is already inside a boundary: with `gcpCore.shadowMode` on it skips the write and returns nothing while the
    plugin records `executed`, and with it off the write is audited twice. gcp-core logs a warning (`a client write was
    shadowed ... older gcp-core-node`) whenever it shadows a direct write; search the backend log for it. Move gcp-core
    and the suite plugins to this version together.
    **Upgrade note**: `gcpCore.shadowMode` is `true` by default, even without a `gcpCore` block, and until this change it
    had no effect on these writes. A deployment that is live through a plugin (plugin shadow mode off) therefore sees one of two outcomes
    after the upgrade, until it sets `gcpCore.shadowMode: false`. A plugin on gcp-core-node 0.2.0 or later that wraps its
    writes in `shadowWrite()` gets a `CONFIG_INVALID` error on each write, and only with non-simulated clients
    (`gcpCore.clients.mode` other than `simulated`; the built-in simulated twins are not wrapped). A direct caller, or a
    plugin on an older pin, gets a silent skip (nothing is sent, no error) plus the new warning in the backend log.
  - Every configured URL must be `https://` without credentials (`http://localhost` is accepted outside
    production); redirects are never followed, so configure the final URL. The shared client refuses any other URL
    at call time too, and `GcpCoreService.http` sends the backend's Google token to `https://*.googleapis.com` only.
  - **GitOps: what the token needs for the preview of shadow mode.** Planning a change request reads the head of the
    target branch, the files and the listing of their directories, not the files alone:
    - GitLab: the scope `read_api`
      ([access token scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/)). `read_repository` is not
      enough: it covers the repository files API and Git over HTTPS, not the branches nor the tree.
    - GitHub: the repository permission **Contents: read** (and **Metadata: read**), for the references, commits, trees
      and contents
      ([permissions of fine-grained tokens](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens)).
    Without it no preview is shown: `openChangeRequest` fails with `FORBIDDEN` (GitHub can answer `NOT_FOUND` for a
    private repository), while `readFile` may still work. Opening change requests needs write access on top (GitLab
    `api`; GitHub **Contents** and **Pull requests**: write).
  - **GitOps: ask what a change request would do, without any write.** `gcpCore.gitops.previewChangeRequest(input)`
    takes the input of `openChangeRequest` and answers `ready` (with the files), `no_change` or `refused` with a typed
    `refusal.reason` (`GitOpsRefusalReason`) and the paths it is about. It only reads (GET), whatever the shadow
    switches and however the service was composed, and answers the same in shadow mode and live. It does not throw for
    a refusal. It tests the token and the target files, not everything: `notChecked` always holds `write_access` and
    `repository_rules`, plus `labels` and `auto_merge` when asked. A provider of the adopter without the method leaves
    it absent (`undefined`): say "not checked" then, never call `openChangeRequest` to find out. One that writes its own
    preview answers for what it does: gcp-core cannot prove that it only reads.
    The errors of `openChangeRequest` carry the same value in `details.reason`. A mutation that throws is the one
    exception: the preview says `mutation_failed` (with the mutation's own reason in `refusal.cause.reason`), and
    `openChangeRequest` throws the very value the mutation threw, class, message and own `details.reason` included;
    `mutation_failed` is added only to an error that had none.
    `not_a_file` covers a directory, a submodule, and a path below a file or a submodule, whether the change writes or
    deletes, and two new files of one request of which one would have to be a directory (`n` and `n/m`). A request may
    delete a file or a link and add files below that name. It may not do the reverse (delete every file of a directory
    and add a file of its name): make two requests. `branch_exists` covers a branch that keeps the new one from being
    made (`a` when `a/b` is asked), by exact name, case included. GitHub's rate limit answered as 403 is
    `rate_limited` when the headers say so.
  - **GitOps: the change is opened on the files as they were read.** The built-in providers resolve the commit of the
    target branch once, read every file at that commit and create the source branch from it (GitLab `start_sha`, GitHub
    the parent of the commit), so a merge landing meanwhile is never overwritten. A plugin that decided on an earlier
    read also says what it read: `version` of `readFileVersion(repository, path, baseBranch)`, given back as
    `expectedVersions: { [path]: version }`, with `null` for a file that was absent (and every file written must be
    named, even a new one). If one of them changed, was deleted, renamed or created since, nothing is written and the
    call fails with `CONFLICT`, `details.reason: 'file_moved'` and `details.paths`: read again and start over. A target
    branch that moved without touching those files is not a conflict. A branch that already exists is a `CONFLICT` too
    (`details.reason: 'branch_exists'`) and is never written to nor deleted: give each request its own branch name.
    **Without `expectedVersions`**, a mutation built from an earlier read (a whole file replaced, say) can undo what was
    merged since with no conflict: a person has to read the diff, so auto-merge is not asked. A provider you override
    should give `version`, honour `expectedVersions` itself and then say so (`honoursExpectedVersions: true`). Without
    that declaration gcp-core compares the versions before calling it (presence only for a file it gives no `version`
    for), **never asks it for auto-merge** and warns on the result, because a merge between that comparison and the
    provider's own write is not seen. A plugin reads the same property on `GcpCoreService.gitops`, where it is always a
    boolean: `false` means auto-merge is not asked, `true` does not by itself mean that it is (see below); absent, with
    an earlier gcp-core-node, it says nothing.
    **Symbolic links and modes.** The built-in providers never replace a symbolic link nor write through one: a change
    of its content (`details.reason: 'symlink'`), or anything under a linked directory (`'linked_directory'`), is
    refused (`INVALID_REQUEST`, `details.paths` names the link): name the file or directory it points to. A deletion of the link itself removes it, whatever it
    points to. GitHub keeps the executable bit, and a change is refused when its truncated listing hides the mode of a
    file. The preview of shadow mode reads the same things and announces the same refusals. On GitLab, a mutation that
    parses the content (JSON) may fail on a link with its parse error instead; nothing is written there either.
    A copy of `GcpCoreService.gitops` (`{ ...gitops }`) carries neither `honoursExpectedVersions` nor
    `previewChangeRequest`: a plugin that builds its own object from the provider forwards both, and only if it leaves
    `openChangeRequest` as it is.
    For a new file, GitLab is asked one call per directory level with one entry per listing, whatever the size of the
    directories; a directory is paged through only to say what stands on the way. GitLab serves a submodule as an empty
    file, so the directory of a file that reads as empty is listed to tell them apart.
    **Rules on commit messages.** With the built-in providers every commit message ends with a
    `Gcp-Core-Request: <id>` line: a GitLab push rule or a GitHub ruleset that restricts commit messages must allow that
    last line, otherwise every change request is refused (nothing unsafe happens).
    **When a write or the opening of the change request fails** (refused, or its answer lost), the built-in providers
    delete the branch only with proof: its head is the commit of this very call (each commit message ends with a
    `Gcp-Core-Request: <random id>` line) and no change request is open on it. Then the same request can be made again.
    A deletion that gets no answer is looked into before the branch is said to be left, and a branch is said to be gone
    only while the target branch can still be read (a forge answers 404 to a lost access too).
    In every other case the branch stays. The error then carries `details.branchLeft` (a forge that cannot be asked is
    one such case), or is `branch_exists` when the branch holds something else: look at it and its change request before
    deleting it, or use another name. A forge that applies a write after it was looked at leaves a branch too. A push
    landing between that look and the deletion is not protected: the deletion does not check the head again.
  - **What a later merge does.** Once the change request is open, the forge merges it three ways against the target as
    it is then: changes to other lines are both kept; changes to the same lines are a conflict, which blocks the merge
    and an auto-merge with it (GitLab: [merge conflicts](https://docs.gitlab.com/user/project/merge_requests/conflicts/);
    GitHub: [merge conflicts](https://docs.github.com/en/pull-requests/reference/merge-conflicts)). Nothing is undone
    silently, but a clean merge is not a checked one: two changes to different lines can be wrong together. Where that
    matters, have the pipeline test the merged result. GitLab: with the **Merge commit** method, turn on
    [merged results pipelines](https://docs.gitlab.com/ci/pipelines/merged_results_pipelines/) (Premium or Ultimate;
    this tests the target as it was when the pipeline ran, and
    [merge trains](https://docs.gitlab.com/ci/pipelines/merge_trains/) test it in merge order). With the semi-linear or
    fast-forward method, auto-merge is cancelled when the target moves, unless automatic rebase is on, which does not
    run the pipeline again ([merge methods](https://docs.gitlab.com/user/project/merge_requests/methods/)). GitHub: in
    the ruleset, require status checks with **Require branches to be up to date before merging**
    ([rules](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#require-status-checks-to-pass-before-merging)).
  - **GitOps auto-merge** (off by default). `gcpCore.gitops.autoMerge.environments` lists the environments where a
    plugin may ask the forge to merge its change request (`autoMerge: true` with `environment`, matched exactly, and
    `expectedVersions` naming every file written: without it the change request is opened, the forge is not asked and
    the result says `unsupported_or_blocked` with a warning).
    **A change may then merge without any human review**: the forge applies its own rules and nothing more. The result
    says `enabled`, `unsupported_or_blocked` (the change request stays open, with a warning that says why), `unknown`
    (a merge is in progress, or the forge did not confirm and the state could not be settled: **check the change
    request**), `already_set` or `already_merged` (somebody else had set auto-merge or merged it: nothing is changed)
    or `not_allowed` (the switch; the forge is not asked). When the forge does not confirm (no answer, server error),
    gcp-core cancels the auto-merge and reads the change request again: after a time-out or a server error, the outcome
    is `unknown` unless the cancellation is confirmed. The audit row carries the same outcome (`executed` for
    `enabled`). A provider you override must honour the field itself; one that ignores it is reported as
    `unsupported_or_blocked`. In shadow mode nothing is written.
    - **`environment` is what the plugin declares**: gcp-core cannot compare it with the files the change touches. Allow
      an environment only for plugins you trust to declare it truthfully, and let the forge's rules on those paths
      (code owners, approvals) hold what must be reviewed.
    - **GitLab** (17.11 or later): the merge request is merged when its merge checks pass (pipeline, approvals,
      threads…), at once if they already do; with no required approval, nobody has to read it. gcp-core asks only once
      the merge request has a pipeline (it waits about 10 seconds), so a project without merge request or branch
      pipelines is never merged automatically.
      **Requirement: turn on Pipelines must succeed**, and the approval rules you need
      ([auto-merge](https://docs.gitlab.com/user/project/merge_requests/auto_merge/)). Without it, a branch pipeline that
      already succeeded lets GitLab merge before the merge request pipeline exists. GitLab cancels the request when a
      new commit is pushed to the branch.
      **Merge trains**: before GitLab 19.1, this API request merges directly, outside the train
      ([merge a merge request](https://docs.gitlab.com/api/merge_requests/#merge-a-merge-request)); do not list
      environments of a project that uses merge trains on an older version.
    - **GitHub**: needs **Allow auto-merge** on the repository, and a **ruleset** on the base branch that requires at
      least one approval and dismisses stale approvals on push; a classic branch protection rule is not read, so it
      does not count. An approval is therefore required again after a later commit, but whoever pushed that commit may
      be the one who approves it: also turn on **Require approval of the most recent reviewable push**
      ([available rules](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)).
      Without that ruleset, or when the pull request can already be merged, it stays open. The merge method asked for is a merge
      commit: a repository that forbids it keeps the pull request open.
  - ITSM tickets and GitOps change requests: the fields a plugin sets itself (`plugin`, `action`, `projectId`,
    `actorEmail`, and the optional `projectId` of a change request) must have a strict format (kebab-case plugin id,
    dotted action, Google Cloud project id, normalised e-mail); they are written byte for byte (project ids such as
    `name-123456` or `my-project-001`, and e-mails such as `ops-12@example.com`, can be copied and searched from the
    ticket), except where a forge reads a reference without any configuration: a zero-width space goes after a sigil
    (`a%12@…`, GitLab's milestone `%`) and before the digits of a `gh-<digits>` or `gl-<digits>` word anywhere in the
    value, as a word (not right after a letter or digit: `my-gh-12` is broken, `high-12` is not). If your tracker or
    forge links other keys (a Jira project key, a GitHub or GitLab custom autolink prefix), list them in
    `gcpCore.referencePrefixes` (`[PROJ, TICKET-]`, default `[]`): the digits after each prefix standing as a word,
    any case, get the same break (`PROJ`: `my-proj-12`, not `myproj-12`); `*` breaks every digit run after a hyphen (then `name-123456` or `my-project-001` is no
    longer byte for byte in tickets: an exact search or a copy into `gcloud --project` fails). A value outside
    the format is refused (`INVALID_REQUEST`: an ITSM result `failed`, a GitOps error). The e-mail format is the
    suite's one definition (`isValidEmail` of gcp-core-common), the one the identity resolver, the directory and
    notifications apply too, so a signed-in user is never refused here: a local part of up to 64 letters, digits and
    `.` `_` `%` `+` `'` `-` that starts and ends with a letter, a digit or `_`; a domain of DNS labels; a top-level
    domain of letters or in its `xn--` form; at most 254 characters. A local part that starts or ends with `.`, `-`,
    `'`, `+` or `%` (`john-@example.com`, `-john@example.com`) is outside it, although RFC 5322 allows all but the
    `.`: the `@` must follow a word character so that it cannot open a forge mention, and a leading sign reads as
    Markdown or a forge sigil. A user whose catalog e-mail is outside the format is not resolved (`UNAUTHENTICATED`,
    "the signed-in user's catalog e-mail is outside the suite's e-mail format", distinct from "no e-mail in the
    catalog"), and such an address is ignored as a group e-mail, a directory user or manager, or a notification
    recipient; each ignored address is logged once as a warning (`gcp-core: an e-mail outside the suite's e-mail
    format was ignored`, fields `source` and `email`: the address normalised, or `<not an address>` for a value that
    is not shaped like one, such as a directory field holding a name), so search the backend log for it when someone
    cannot sign in or a message did not arrive. gcp-core passes its logger to its own directory and notifications;
    a plugin that builds the identity resolver itself passes its own: `createUserIdentityResolver({ userInfo,
    catalog, auth, logger })` (without `logger`, a refused sign-in e-mail is not logged). The signed-in user's e-mail is read from the catalog (`spec.profile.email` of the user's own entity), so allow `User` entities only from trusted locations (catalog rules), and the plugins refuse the user's calls (`UNAUTHENTICATED`, "carried by more than one User entity") when another entity carries the same address, compared as `normalizeEmail` does (for this, the `User` entities that have an e-mail are listed at most once per cache period); the plugin passes a `catalog` that offers `getEntities` and `getEntitiesByRefs` (the Backstage catalog service does). `isValidEmail` checks a value once normalised (`' A@Example.com'` passes): a plugin
    keeps `normalizeEmail(value)`, or checks a value it stores as typed with `isCanonicalEmail`. The requester's text
    (summary, details, title, description, commit message) is cut to its length cap, then neutralised so that no
    forge or tracker acts on it; those trusted values and ISO dates inside it stay intact. No line of a change request
    title, description or commit message reads as a git trailer, since a merge commit can carry it (a title such as
    `feat: x` gets a zero-width space before it), except the `Gcp-Core-Request` line gcp-core adds to its commits;
    ticket text keeps its `key: value` lines.
  - ITSM `webhook`: a JSON `POST` of the event with a `timestamp`; with `itsm.webhook.secret`, the headers
    `X-Gcp-Core-Timestamp` (Unix seconds) and `X-Gcp-Core-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<body>">`.
    The receiver recomputes the signature over the raw body and rejects an old timestamp. In shadow mode no ticket
    is created by a real ITSM mode (the call returns `skipped`).
  - Notifications: a `skipped` result says why in `reason`: `shadow` (held back by shadow mode), `no-recipient` (live,
    but no address passed the e-mail check, or, in `backstage-notifications` mode, no catalog user matched) or
    `log-only` (`log` mode, which never delivers). The field is optional: a provider override or an older gcp-core
    may leave it out, so a plugin reads a missing or unknown reason as "no reason given" (journal it as before).
  - Notifications `smtp`: gcp-core builds a nodemailer transport from `gcpCore.notifications.smtp` (`host`, `port`,
    `secure`, `username`, `password`, `from`). STARTTLS is required unless `secure: true` (implicit TLS) or
    `requireTls: false` (a plain internal relay, stated explicitly). A missing `host` or `from` stops the backend at
    start. To use another transport, pass it as `gcpCoreServiceFactory({ overrides: { smtpTransport } })`.
  - Notifications `backstage-notifications`: install the Backstage notifications backend; gcp-core's default service
    factory picks up `notificationService` by itself (no module needed). Notifications are sent with the
    credentials of the first plugin that injects gcp-core. Recipients are matched to catalog users by
    `spec.profile.email`; e-mails without a user are counted in `unmatchedRecipients`. With your own service
    factory, call `attachGcpCoreNotificationService(gcpCore, notificationService)` from a module. **Trust:** this
    mode, like the `catalog` directory, believes the catalog: whoever can register a `User` entity carrying someone's
    e-mail would receive that person's notifications (and be that person for the directory). gcp-core refuses an
    e-mail claimed by several entities (it reaches nobody and the directory says `unknown`), but it cannot tell the
    only claimant from an impostor: allow `User` entities only from your organization sync (catalog rules,
    `catalog.rules`), as for `trustCatalogGroups`, or use `smtp`.
  - **Users and groups in the catalog are yours to provide.** gcp-core and the suite plugins import no user and no
    group: fill the catalog with `User` and `Group` entities with your own entity provider (or the Backstage one for
    your identity provider). Each user needs a `spec.profile.email` that no other `User` entity carries. An e-mail
    claimed by two `User` entities is refused as ambiguous: the signed-in user's calls are refused
    (`UNAUTHENTICATED`), and the `catalog` directory does not know that person.
  - **Directory `catalog` is a degraded mode**, not a source of truth about people. A user it finds is always
    `active`, so it never reports a leaver. A user it does not find (removed from the catalog, no e-mail, an
    ambiguous e-mail, an e-mail outside the suite's e-mail format described above) is `unknown`, never `inactive`; a
    plugin may still read "not found" as a departure. In this mode a suite plugin only flags such a person and an
    administrator decides: automatic revocation needs `http`, `ldap` or `google-workspace`. Attributes
    come from the entity's `metadata.labels`, so they are limited to what a label can hold
    ([descriptor format](https://backstage.io/docs/features/software-catalog/descriptor-format#labels-optional)). If
    eligibility or leaver detection matters, use `http`, `ldap` or `google-workspace`.
  - Directory `http`: a URL template with `{email}`, bearer, header or OAuth2 client-credentials auth, `fields`
    (dotted paths) and an optional `managerLookup`; `catalog` reads `User` entities (above). The status at `fields.active`
    is `active` when it is in `activeValues` (default `true`, `active`, `ACTIVE`, `1`), `inactive` when it is in
    `inactiveValues` (default `false`, `inactive`, `INACTIVE`, `0`), and `unknown` otherwise: only a value you list
    can make a person purgeable, so list your directory's leaver values (e.g. `terminated`) in `inactiveValues`.
    Before this version an unlisted value was `inactive` when `inactiveValues` was absent. The account exposes it as
    `activity` (`active` / `inactive` / `unknown`; the former boolean `active` was replaced by it): gate purges on
    `isConfirmedInactive`.
  - Directory `google-workspace`: the Admin SDK Directory API, read only
    ([users](https://developers.google.com/workspace/admin/directory/reference/rest/v1/users)). Set `customerId`
    and `domains` (**every** domain and alias domain of the account: an address elsewhere is an error, because
    Google could not tell whether that person left), grant the admin role
    ([`docs/iam-permissions.md`](docs/iam-permissions.md)) and enable the Admin SDK API on the project.
    - `suspended` (by an administrator or by Google) is `inactive`; `archived` is `archivedAs` (default `unknown`).
    - A user absent from `users.get` is searched in the deleted users (all pages, kept 60 s): found = `inactive`.
      Google documents [20 days](https://knowledge.workspace.google.com/admin/users/restore-a-recently-deleted-user)
      to restore a deleted user; how long `users.list?showDeleted=true` lists one is **to verify** on your account.
      An older deletion reads `unknown` from `getActivity` and `undefined` from `getAccount`, as an address that
      never existed does: a consumer may apply its own rule (the GCA license manager treats it as a confirmed
      leaver).
    - Never "not found": a permission, quota or network failure, a listing that cannot be read to its end, two
      deleted accounts for one address, an address outside `domains`. `getAccount` throws, `getActivity` answers
      `unknown`, and `getAccounts` rejects the whole batch.
    - Give the role on **every** organizational unit: what the role cannot see may read as absent.
    - An address is not a person: when a leaver's address is given to a colleague, as their own or as an alias, it
      reads as that colleague, `active`, with their attributes. Keep a leaver's address unused while it still holds
      anything.
    - With `serviceAccount`, a token that cannot be minted is a configuration or outage error, never "not found";
      the value must be the account's e-mail address (checked at start).
    - Custom attributes: `customSchemas.<schema>.<field>`; standard ones by path
      (`organizations.primary.department`; `primary` is the entry flagged so, or the only one).
    - **Verify on your account before relying on it** (not testable without one): the service account, with the
      role alone, reads a user, a suspended user and the deleted users with their custom fields; an alias address
      finds its user; your runtime's ADC token carries the directory scope (otherwise set `serviceAccount`).
  - Directory `ldap`: LDAPS (`ldaps://`) or StartTLS (`ldap://` with `startTls: true`), certificate and host name
    always verified (`ca` for a private CA); a plain connection is refused at start. A certificate that does not
    verify is found at the first lookup (`CONFIG_INVALID`). Bind with a **read-only** account. One connection per
    lookup, at most 4 at a time for a batch.
    - `filter` (default `(mail={email})`) searches `baseDn` and below; the address is escaped
      ([RFC 4515](https://www.rfc-editor.org/rfc/rfc4515) §3). When `baseDn` has no live entry, `departed.baseDn` is
      searched: an entry there is `inactive`. A live entry wins over a departed one.
    - **A directory that hides entries by access control answers an empty result, not an error**, and so does a
      filter on an attribute the server does not know: the person then reads as not found, which a consumer may
      treat as a departure (the GCA license manager does). Before relying on it, check with the bind account that a
      known person of **every** branch is found, and keep leavers visible (in `departed` or with a flag).
    - For an account not found, `getActivity` answers `unknown` and `getAccount` returns `undefined`.
    - Never "not found": any failure, a size, time or administrative limit, a referral or a continuation reference
      (not followed), several entries for one address. `getAccount` throws, `getActivity` answers `unknown`,
      `getAccounts` rejects the whole batch. A search base at the root of a domain that always returns continuation
      references (Active Directory) makes every unknown address an error: point `baseDn` at the branch of the people.
    - A bit field such as Active Directory `userAccountControl` is compared as a whole value: list the values in
      `activeValues` and `inactiveValues`. `managerEmail` needs an attribute holding an address, not a DN.
    - Without lists, the flag reads `TRUE`, `true`, `active`, `ACTIVE`, `1` as active and `FALSE`, `false`,
      `inactive`, `INACTIVE`, `0` as inactive: `active` must name an attribute that is true for an active person.
    - DNs are compared by value (RFC 4514 escapes). A server sending more than 5 MB on one connection is cut off.
- Frontend: [`templates/frontend-wiring.tsx`](templates/frontend-wiring.tsx) registers the API of the project picker
  (new frontend system, and the legacy system variant); the style sheet is in §3.

## 6. Verify

1. `GET /api/gcp-core/v1/health` returns `status: ok`, `shadowMode: true` and the modes you configured (no
   `simulated` left by mistake).
2. Signed in as a known user, `GET /api/gcp-core/v1/projects/mine` lists the projects you expect at the expected
   level, and none outside the perimeter. Check one user per access source.
3. The backend logs show `gcp-core ready` with the modes, and no warning about simulated defaults.
4. No token or directory payload appears in the logs.

## 7. Report upstream

Upstream first (SUITE.md §7): anything you had to work around — a missing configuration key, a hard-coded value, a
wrong step in this playbook, a permission that was not enough — is reported in
[gcp-backstage-plugins/backstage-gcp-core](https://github.com/gcp-backstage-plugins/backstage-gcp-core/issues/new/choose)
(Fork change, bug or feature form) **before** any local patch, public-safe (no company name, project id, host or
secret). A local patch without an upstream issue is a defect of the integration.
