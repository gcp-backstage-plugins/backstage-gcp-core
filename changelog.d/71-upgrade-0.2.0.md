bump: breaking

- `-node`: since 0.2.0 `gcpCore.shadowMode`, `true` by default even without a `gcpCore` block, also covers the writes
  of the Google clients (`cloudIdentityGroups` memberships, `serviceUsage` enable and disable), simulated twins
  excepted. A live plugin keeps failing or skipping these writes until `gcpCore.shadowMode: false`: a plugin that wraps
  them in its own `shadowWrite()` gets `CONFIG_INVALID`; a direct caller, or a plugin on an older `-node`, sends
  nothing, gets no error and leaves a warning in the backend log (#74).
- `-node`: since 0.2.0 an e-mail carried by more than one catalog `User` entity is refused: the identity resolver
  answers `UNAUTHENTICATED` to the sign-in that has it, and the `catalog` directory finds nobody for it (#87).
