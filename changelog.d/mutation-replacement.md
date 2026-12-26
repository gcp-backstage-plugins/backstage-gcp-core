bump: fix

- `-node`: `tfvarsSetMutation` writes a value as given. A value holding `$&`, `` $` ``, `$'`, `$1` or `$$` changed the
  file when the key was already there; `${` and `%{` are now escaped, `\b` and `\f` use escapes that HCL reads, and an
  assignment on several lines is replaced whole (it left its other lines behind).
- `-node`: `tfvarsSetMutation` finds an indented assignment instead of appending a second one, leaves alone the same
  name inside a map, a comment or a heredoc, keeps a comment after the assignment and the line ends of the file. The
  comments **inside** an assignment that is replaced are lost.
- `-node`: `tfvarsSetMutation` now throws on a value with no literal form (`undefined`, `NaN`, an infinite number, half a
  surrogate pair) and on a file whose strings, comments or brackets are not closed.
- `-node`: `jsonFileMutation` and `stableJson` throw rather than write something else (no value, `NaN`, an infinite
  number, and in `jsonFileMutation` a number of the file that JavaScript cannot hold). A date is written as its text,
  and the CRLF line ends of a file are kept.
