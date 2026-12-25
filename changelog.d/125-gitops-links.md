bump: fix

- `-node`: the built-in providers also refuse a new file under a linked directory, and GitHub deletes a link to a
  directory or to nothing instead of refusing. GitHub now reads the trees on the way of a new or deleted file in a
  directory; GitLab lists them for a new one (#125).
- `-node`: the shadow preview of a built-in provider announces these refusals. It now reads the head of the target branch
  (and, on GitHub, the commit and its trees for a file that is changed, or is in a directory) (#125).
- `-node`: GitLab lists a directory once per change request, not once per file (#125).
