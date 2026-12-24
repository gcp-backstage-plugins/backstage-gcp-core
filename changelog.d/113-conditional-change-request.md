bump: breaking

- `-node`: `openChangeRequest` writes on the commit its files were read at, so a merge landing meanwhile is no longer
  overwritten. New optional `version` (of `readFileVersion`) and `expectedVersions` (of `openChangeRequest`): a file that
  moved is refused with `CONFLICT`. **`autoMerge` is now asked only when `expectedVersions` names every file written**;
  pass the versions read, and honour both in a provider you override (#113).
- `-node`: the built-in GitHub and GitLab providers read the target branch to get its commit, so a missing target branch
  is `NOT_FOUND`; the simulated provider refuses to merge over a file that changed, and an existing branch is a
  `CONFLICT` (#113).
