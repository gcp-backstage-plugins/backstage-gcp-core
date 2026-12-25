bump: fix

- `-node`, `-common`: the auto-merge outcome says only what is known, with the values `unknown`, `already_set` and
  `already_merged`; code that switches on `autoMerge` must handle them (#110).
