#!/usr/bin/env node
'use strict';
// `prepublishOnly` (npm) and `prepublish` (Yarn) of every package: publishing a package from its directory is always
// refused. The release workflow publishes the checked tarballs instead (docs/RELEASING.md), where these scripts do
// not run. This stops mistakes; what stops anyone else is npm: trusted publisher, 2FA, tokens disallowed.
process.stderr.write(
  'Publishing from a package directory is disabled: releases go through the release workflow (docs/RELEASING.md).\n',
);
process.exit(1);
