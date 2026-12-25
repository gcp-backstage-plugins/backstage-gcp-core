bump: feature

- `-node`: `previewChangeRequest(input)` on the GitOps providers and `GcpCoreService.gitops`: what
  `openChangeRequest` would do or refuse, from reads alone, the same whatever the shadow switches. Optional: a provider
  of the adopter may have none, and it is never made up from `openChangeRequest` (#133).
- `-node`, `-common`: every refusal has a typed reason (`GitOpsRefusalReason`), on the errors of `openChangeRequest`
  too. Below a linked directory the reason is `linked_directory` (was `symlink`) (#133).
- `-node`: in shadow mode, `openChangeRequest` of a built-in provider now refuses everything a live call would, a branch
  that exists, an invalid requester or branch name included (#133).
- `-node`: a change of a directory, of a submodule, or of a path below a file or a submodule is refused (`not_a_file`)
  on both forges, deletions included: GitLab would have overwritten a directory or a submodule with a new file (#133).
- `-node`: GitLab checks a new file with one call per directory level and one entry per listing, instead of paging
  through its parents (#130).
- `-node`: a branch named like a part of the new one (`a` for `a/b`), or below it, is told as `branch_exists` before
  any write (#133).
- `-node`: a GitLab submodule, which its files API serves as an empty file, is refused (`not_a_file`); two new files
  of which one must be a directory for the other are refused; the simulator refuses a directory and a path below a file
  (#133).
- A plugin that rebuilds the provider object (`{ ...service.gitops }` or its own literal) must forward
  `previewChangeRequest` and `honoursExpectedVersions`, which a copy does not carry, and only if it does not replace
  `openChangeRequest` (#133).
- `-node`: a 403 that GitHub marks as a rate limit carries `details.rateLimited` (#133).
