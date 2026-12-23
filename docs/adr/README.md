# Architecture decisions (ADR)

One file per decision: `NNNN-short-title.md`, format of the harness template
([`.harness/docs/adr/TEMPLATE.md`](../../.harness/docs/adr/TEMPLATE.md)): Context → Options → Decision →
Consequences. Status: Proposed · Accepted · Superseded by NNNN. A decision that is not in an ADR is not a decision.
An accepted ADR is never rewritten: it is superseded, or amended with a dated note at the end of the file.

Every external fact cites an official source read on the date given in the ADR. What could not be verified is
listed under "Open questions" of the ADR, never stated as a fact. The suite-wide contract is
[`docs/suite/SUITE.md`](../suite/SUITE.md); the intent is [`docs/spec/gcp-core-spec.md`](../spec/gcp-core-spec.md).

| ADR | Title | Status |
|---|---|---|
| [0001](0001-architecture-and-packages.md) | Architecture and packages: four packages, New Backend System only, dependency budget | Accepted |
| [0002](0002-google-and-external-api-access.md) | Google and external API access: ADC only, plain REST over `google-auth-library`, a simulated twin per dependency | Accepted |
| [0003](0003-gcp-core-is-a-service-not-a-plugin.md) | gcp-core is a service, not a plugin: `gcpCoreServiceRef` replaces the spec's extension points | Accepted |
| [0004](0004-distribution-as-git-dependency.md) | Distribution before npm: a Yarn git dependency pinned to a commit, built by `prepack` | Accepted |
| [0005](0005-project-access-resolution.md) | Project access resolution: derived filters, composite merge, TTL cache, scope guard, explicit modes in production | Accepted |
| [0006](0006-releases.md) | Releases: one version, Yarn packs, npm publishes with trusted publishing, no Changesets | Proposed |

The lot plan that implements these decisions is [`docs/LOTS.md`](../LOTS.md).
