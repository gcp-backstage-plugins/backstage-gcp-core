# Pending changelog entries

A pull request that changes what an adopter sees in a published package adds **one file** here,
`<issue>-<slug>.md`:

```markdown
bump: fix

- `-node`: what changed, as an adopter sees it (#123).
```

`bump:` is `breaking` (an adopter must change something), `feature` or `fix`. Before 1.0.0, `breaking` moves the minor
version and the others the patch, so that a `^0.x.y` range takes them. The release pull request folds these files into
[CHANGELOG.md](../CHANGELOG.md) ([docs/RELEASING.md](../docs/RELEASING.md)).

`scripts/changelog-check.py` warns in CI when a pull request changes `templates/`, a `config.d.ts`, the permissions or
`docs/iam-permissions.md` without an entry. When the recommended commit moves (README › Install), update README ›
What's new with it.
