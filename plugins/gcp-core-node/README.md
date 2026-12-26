# @gcp-backstage/backstage-plugin-gcp-core-node

Backend library of the gcp-core foundation: GcpCoreService (ADC auth, project access resolvers, ITSM, GitOps, directory, notifications), Google clients with simulated twins, shadow writes, advisory locks, audit, CSV and telemetry helpers.

Part of the GCP plugin suite for Backstage. **Pre-alpha**: before 1.0.0, a new minor version can break; the
[changelog](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/master/CHANGELOG.md) says what.

```bash
yarn add @gcp-backstage/backstage-plugin-gcp-core-node
```

Configuration keys are declared in the configuration schema of the package (`gcpCore`). With no configuration everything is simulated, and every external write is in shadow mode by default.

- Install and configure: [HOW_TO_INTEGRATE.md](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/master/HOW_TO_INTEGRATE.md)
- Source and issues: [backstage-gcp-core](https://github.com/gcp-backstage-plugins/backstage-gcp-core)
- Licence: Apache-2.0
