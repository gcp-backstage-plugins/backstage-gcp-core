bump: fix

- `-node`: the built-in GitHub and GitLab providers no longer replace a symbolic link: a change of its content fails
  with `INVALID_REQUEST` (`details.reason: 'symlink'`). GitHub used to write a regular file instead of the link; GitLab
  made the link point to the new content. GitLab lists the directory of a changed file only when its content ends with
  no newline (#120).
- `-node`: the built-in GitHub provider refuses a change when GitHub truncates the listing that holds the file, instead
  of dropping its executable bit (#120).
- `-node`: `details.branchLeft` is also given when the target branch cannot be read any more: a 404 on the new branch
  then proves nothing (#120).
- `-node`: `honoursExpectedVersions` of `GcpCoreService.gitops` is no longer copied by `{ ...service.gitops }` (#120).
