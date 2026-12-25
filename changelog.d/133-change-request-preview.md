bump: feature

- `-node`: `previewChangeRequest(input)` on the GitOps providers and `GcpCoreService.gitops`: what
  `openChangeRequest` would do or refuse, from reads alone, the same whatever the shadow switches. Optional: a provider
  of the adopter may have none, and it is never made up from `openChangeRequest` (#133).
- `-node`, `-common`: every refusal has a typed reason (`GitOpsRefusalReason`), on the errors of `openChangeRequest`
  too. Below a linked directory the reason is `linked_directory` (was `symlink`) (#133).
- `-node`: in shadow mode, `openChangeRequest` of a built-in provider now refuses everything a live call would, a branch
  that exists, an invalid requester or branch name included (#133).
- `-node`: GitLab lists the directory of a new file, and refuses one that is a directory (#133).
- `-node`: a 403 that GitHub marks as a rate limit carries `details.rateLimited` (#133).
