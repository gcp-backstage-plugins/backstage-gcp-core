bump: feature

- `-node`: the Cloud Identity groups client offers `lookupMember(group, account)`, the look-up of one direct membership:
  `member`, `absent` or `unknown` with its reason, `unknown` on a doubt (expired membership, group larger than one page). The built-in clients have it; it is
  optional on the interface, so a client of the adopter keeps compiling (#127).
