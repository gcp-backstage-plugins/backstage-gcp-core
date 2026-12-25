// Frontend wiring of the gcp-core UI kit in the adopter's app. The kit is a library: suite plugins render its
// components; the app only provides the API that the ProjectPicker calls (REST of gcp-core-backend).

// New frontend system (`createApp` from @backstage/frontend-defaults): register the API with an extension.
// The kit is drawn with @backstage/ui: the app loads its style sheet once (`packages/app/src/index.tsx`), in both
// frontend systems. Without it the controls show unstyled. A recent Backstage app may import it already.
import '@backstage/ui/css/styles.css';
import { ApiBlueprint, createFrontendModule, discoveryApiRef, fetchApiRef } from '@backstage/frontend-plugin-api';
import { GcpCoreClient, gcpCoreApiRef } from '@gcp-backstage/backstage-plugin-gcp-core-react';

export const gcpCoreApiModule = createFrontendModule({
  pluginId: 'app',
  extensions: [
    ApiBlueprint.make({
      name: 'gcp-core',
      params: defineParams =>
        defineParams({
          api: gcpCoreApiRef,
          deps: { discoveryApi: discoveryApiRef, fetchApi: fetchApiRef },
          factory: ({ discoveryApi, fetchApi }) => new GcpCoreClient({ discoveryApi, fetchApi }),
        }),
    }),
  ],
});
// createApp({ features: [gcpCoreApiModule, ...] })

// Legacy frontend system (`createApp` from @backstage/app-defaults): add the factory to `packages/app/src/apis.ts`.
//
// import { createApiFactory, discoveryApiRef, fetchApiRef } from '@backstage/core-plugin-api';
// export const apis = [
//   createApiFactory({
//     api: gcpCoreApiRef,
//     deps: { discoveryApi: discoveryApiRef, fetchApi: fetchApiRef },
//     factory: ({ discoveryApi, fetchApi }) => new GcpCoreClient({ discoveryApi, fetchApi }),
//   }),
// ];
