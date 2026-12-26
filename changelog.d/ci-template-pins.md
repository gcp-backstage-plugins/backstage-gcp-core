bump: fix

- `templates/ci/github/`: the actions are pinned to the commit of a release (checkout v7.0.1, google-github-actions/auth
  v3.0.0, setup-terraform v4.0.1) instead of a `<sha>` placeholder; re-check them before use.
