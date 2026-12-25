bump: feature

- `-node`: the Cloud Identity groups client offers `lookupMember(group, account)`, the look-up of one direct membership:
  `member`, `absent` or `unknown` with its reason, never `absent` on a doubt. The built-in clients have it; it is
  optional on the interface, so a client of the adopter keeps compiling (#127).
