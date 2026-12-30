# Changelog

The four packages share one version ([docs/RELEASING.md](docs/RELEASING.md)). Before 1.0.0, a new minor version can
break. Pending entries are in [changelog.d/](changelog.d/README.md).

Until the first release, gcp-core and the plugins of the suite move together: they pin one commit of gcp-core,
[the recommended one](README.md#install).

## 0.3.0 - 2026-12-30

### Breaking changes

- First release on npm of `-common`, `-node`, `-backend` and `-react`. Adopters replace their git pins with a version
  range (HOW_TO_INTEGRATE.md, "From the git pin to npm"). The entries below also hold what changed since older pins,
  including pins that already declared 0.2.0.
- `-react`: the UI kit is drawn with `@backstage/ui`, a new peer dependency (#98). Coming from a pin without it (before
  the merge of #99): the app adds `@backstage/ui` `^0.20.0` and imports `@backstage/ui/css/styles.css` once
  (HOW_TO_INTEGRATE.md, "Screens").
- `-node`: with GitLab GitOps, the preview of shadow mode now reads the target branch and directory listings: give the
  token the scope `read_api`. With `read_repository` only, `openChangeRequest` fails with `FORBIDDEN` (#125). With
  GitHub, the token needs the repository permission **Contents: read** (and **Metadata: read**).
- `-node`: the built-in GitHub and GitLab providers refuse a change of a symbolic link's content
  (`details.reason: 'symlink'`) and anything under a linked directory (`'linked_directory'`): name the file or directory
  the link points to. Code that matched `symlink` for a linked directory, from a pin that already refused it, matches
  `linked_directory` now (#120, #125, #133).
- `-node`: a change of a directory or a submodule, or of a path below a file or a submodule, is refused (`not_a_file`)
  on both forges, deletions included; before, GitLab could overwrite a directory or a submodule with a new file. Two new
  files of which one must be a directory for the other are refused too (#133).
- `-node`: in shadow mode, `openChangeRequest` of a built-in provider now refuses everything a live call would, a branch
  that exists and an invalid requester or branch name included, where it answered `shadow_skip`: handle these errors in
  shadow mode too (#133).
- `-node`: a plugin that rebuilds the provider object (`{ ...service.gitops }` or its own literal) forwards
  `previewChangeRequest` and `honoursExpectedVersions`, which a copy does not carry, and only if it does not replace
  `openChangeRequest` (#133).
- `-node`: `openChangeRequest` writes on the commit its files were read at, so a merge landing meanwhile is no longer
  overwritten. New optional `version` (of `readFileVersion`) and `expectedVersions` (of `openChangeRequest`): a file that
  moved is refused with `CONFLICT`. **`autoMerge` is now asked only when `expectedVersions` names every file written**;
  pass the versions read, and honour both in a provider you override (#113).
- `-node`: a provider you override says `honoursExpectedVersions: true` once it honours them; without it gcp-core checks
  the versions before calling it, never asks it for auto-merge and warns (#113).
- `-node`: the commit message of the built-in providers ends with a `Gcp-Core-Request: <id>` line. A branch is deleted
  after a failure only when it is proven to be the call's own, with no change request; else `details.branchLeft` (#113).
  A GitLab push rule or a GitHub ruleset that restricts commit messages must accept that last line, otherwise every
  change request is refused.
- `-node`: the built-in GitHub and GitLab providers read the target branch to get its commit, so a missing target branch
  is `NOT_FOUND`; the simulated provider refuses to merge over a file that changed, and an existing branch is a
  `CONFLICT` (#113).
- `-node`: since 0.2.0 `gcpCore.shadowMode`, `true` by default even without a `gcpCore` block, also covers the writes
  of the Google clients (`cloudIdentityGroups` memberships, `serviceUsage` enable and disable), simulated twins
  excepted. A live plugin keeps failing or skipping these writes until `gcpCore.shadowMode: false`: a plugin that wraps
  them in its own `shadowWrite()` gets `CONFIG_INVALID`; a direct caller, or a plugin on an older `-node`, sends
  nothing, gets no error and leaves a warning in the backend log (#74). On a live deployment, set it to `false` when
  the plugin's own shadow mode is off, and move gcp-core and the plugins together.
- `-node`: since 0.2.0 an e-mail carried by more than one catalog `User` entity is refused: the identity resolver
  answers `UNAUTHENTICATED` to the sign-in that has it, and the `catalog` directory finds nobody for it (#87). Give each
  `User` entity its own address.
- `-node`: `tfvarsSetMutation` now throws on a value with no literal form (`undefined`, `NaN`, an infinite number, half a
  surrogate pair) and on a file whose strings, comments or brackets are not closed. Handle the error, or give a value
  that can be written.
- `-node`: `jsonFileMutation` and `stableJson` throw rather than write something else (no value, `NaN`, an infinite
  number, and in `jsonFileMutation` a number of the file that JavaScript cannot hold). A date is written as its text,
  and the CRLF line ends of a file are kept. Handle the error, or give a value that can be written.

### Added and changed

- `-node`: new directory sources `ldap` and `google-workspace` (`gcpCore.directory.mode`) (#90, #91).
- `-react`: new `RequiredSelect` (a `Select` of `@backstage/ui` that stops its form while nothing is chosen) and
  `BreakableText` (breaks a long name or address after `.`, `@` or `-`) (#101).
- `-react`: `StatusChip` takes `wrap`; a label of more than 32 characters now wraps by default (#101).
- `-react`: `AuditLogTable` shows local date and time with its zone, and the UTC time under it, instead of the ISO string;
  `KpiTile` writes its figure smaller, above all on a phone; the error of `CsvExportButton` has its own background
  (#101).
- `templates/frontend-wiring.tsx` imports the style sheet of `@backstage/ui` (#101).
- `-react`: `KpiTile` with a `status` says it to a screen reader; `ShadowModeBadge` is a button that shows its
  explanation on a tap or a key press, instead of a tooltip only (#101).
- `-node`: `GcpCoreService.gitops.honoursExpectedVersions` is a boolean, so that a plugin knows when auto-merge is not
  asked because the provider does not honour `expectedVersions` (#117).
- `-node`: `previewChangeRequest(input)` on the GitOps providers and `GcpCoreService.gitops`: what
  `openChangeRequest` would do or refuse, from reads alone, the same whatever the shadow switches. Optional: a provider
  of the adopter may have none, and it is never made up from `openChangeRequest` (#133).
- `-node`, `-common`: every refusal has a typed reason (`GitOpsRefusalReason`), on the errors of `openChangeRequest`
  too. A value that a mutation throws is thrown as it is, with `details.reason: 'mutation_failed'` added when it had
  none (#133).
- `-node`: GitLab checks a new file with one call per directory level and one entry per listing, instead of paging
  through its parents (#130).
- `-node`: a branch named like a part of the new one (`a` for `a/b`), or below it, is told as `branch_exists` before
  any write (#133).
- `-node`: a GitLab submodule, which its files API serves as an empty file, is refused (`not_a_file`); the simulator
  refuses a directory and a path below a file (#133).
- `-node`: a 403 that GitHub marks as a rate limit carries `details.rateLimited` (#133).
- `-node`: the Cloud Identity groups client offers `lookupMember(group, account)`, the look-up of one direct membership:
  `member`, `absent` or `unknown` with its reason, `unknown` on a doubt (expired membership, group larger than one page). The built-in clients have it; it is
  optional on the interface, so a client of the adopter keeps compiling (#127).
- `-node`, `-common`: optional auto-merge on `openChangeRequest` (`autoMerge` with `environment`), allowed per
  environment by the new setting `gcpCore.gitops.autoMerge.environments`, off by default (#89).

### Fixed

- `-node`, `-common`: the auto-merge outcome says only what is known, with the values `unknown`, `already_set` and
  `already_merged`; code that switches on `autoMerge` must handle them (#110).
- `-node`: `details.branchLeft` no longer names a branch whose deletion was done but not answered (#116).
- `-node`: the built-in GitHub provider keeps the executable bit of a file it changes; it reads the Git trees of the
  base commit for it (#116).
- `-node`: the built-in GitHub and GitLab providers no longer replace a symbolic link: a change of its content fails
  with `INVALID_REQUEST` (`details.reason: 'symlink'`). GitHub used to write a regular file instead of the link; GitLab
  made the link point to the new content. GitLab lists the directory of a changed file only when its content ends with
  no newline (#120).
- `-node`: the built-in GitHub provider refuses a change when GitHub truncates the listing that holds the file, instead
  of dropping its executable bit (#120).
- `-node`: `details.branchLeft` is also given when the target branch cannot be read any more: a 404 on the new branch
  then proves nothing (#120).
- `-node`: `honoursExpectedVersions` of `GcpCoreService.gitops` is no longer copied by `{ ...service.gitops }` (#120).
- `-node`: the built-in providers also refuse a new file under a linked directory, and GitHub deletes a link to a
  directory or to nothing instead of refusing. GitHub now reads the trees on the way of a new or deleted file in a
  directory; GitLab lists them for a new one (#125).
- `-node`: the shadow preview of a built-in provider announces these refusals. It now reads the head of the target branch
  (and, on GitHub, the commit and its trees for a file that is changed, or is in a directory) (#125).
- `-node`: GitLab lists a directory once per change request, not once per file (#125).
- `-react`: `KpiTile` with a `status` shows it in words ("Status: Amber"), not by the colour of its accent alone (#126).
- `-react`: `AuditLogTable` no longer breaks the page ("Cannot change the id of an item") when its entries change in
  place: a filter, a sort, a page, a refresh. A row has the id of its entry (#147).
- `-react`: `PeriodSelector` and `ProjectPicker` show an option given twice once (#147).
- `templates/ci/`: use the numeric ids recommended by Google in the workload identity condition, and map each claim it
  names. Existing GitLab setups should add the project id.
- `templates/ci/github/`: the actions are pinned to the commit of a release (checkout v7.0.1, google-github-actions/auth
  v3.0.0, setup-terraform v4.0.1) instead of a `<sha>` placeholder; re-check them before use.
- `-node`: `tfvarsSetMutation` writes a value as given. A value holding `$&`, `` $` ``, `$'`, `$1` or `$$` changed the
  file when the key was already there; `${` and `%{` are now escaped, `\b` and `\f` use escapes that HCL reads, and an
  assignment on several lines is replaced whole (it left its other lines behind).
- `-node`: `tfvarsSetMutation` finds an indented assignment instead of appending a second one, leaves alone the same
  name inside a map, a comment or a heredoc, keeps a comment after the assignment and the line ends of the file. The
  comments **inside** an assignment that is replaced are lost.
- CI templates: a tighter identity for applying the IAM. GitHub: bound to the workflow file, on a push to the protected
  branch, in a job of its own. GitLab: a protected branch and a push pipeline are required. A pull or merge request no
  longer shows a plan: it is only validated, without any Google Cloud credential. Manual, scheduled, web, API and
  triggered runs no longer get the identity.
- If you copied a template, move in this order so that access is not lost: protect the branch; create a workload
  identity pool and provider of this project's own with the mappings and condition of the template's header; grant
  `roles/iam.workloadIdentityUser` to the new member, the former grant still there; point the pipeline at the new
  provider (GitHub: `GCP_WIF_PROVIDER`; GitLab: `WIF_PROVIDER`); see one push run work, restoring the former
  values if it does not; then remove the former grant. Only if your present pool and provider serve this project alone
  may you add the mappings and the condition to that provider instead.
