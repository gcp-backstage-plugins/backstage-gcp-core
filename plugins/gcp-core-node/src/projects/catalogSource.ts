import type { AuthService } from '@backstage/backend-plugin-api';
import { CATALOG_FILTER_EXISTS } from '@backstage/catalog-client';
import type { CatalogService } from '@backstage/plugin-catalog-node';
import { GcpCoreError, normalizeEmail } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { CatalogUser } from '../directory/real';
import type { AnnotatedEntity, CatalogProjectSource } from './catalog';

/**
 * The catalog search lowercases a stored value, but does not trim it nor strip a principal prefix, and does not
 * index one longer than 200 characters (`@backstage/plugin-catalog-backend` 4.1.0, `buildEntitySearch`). Whether a
 * query by e-mail can miss this stored value although it is the same address for the suite (`normalizeEmail`).
 */
const missedByEmailQuery = (stored: string) => stored.length > 200 || stored.toLowerCase() !== normalizeEmail(stored);

const refOf = (u: CatalogUser) => `${u.metadata.namespace ?? 'default'}/${u.metadata.name}`.toLowerCase();

/**
 * Reads annotated entities through `catalogServiceRef` with the plugin's own service credentials.
 * `findUsersByEmail` compares addresses as `normalizeEmail` does: besides the query by e-mail, it lists the `User`
 * entities that have an e-mail, at most once per `ttlSeconds` (default 60), and keeps those the query cannot match.
 */
export function createCatalogServiceProjectSource(deps: {
  catalog: Pick<CatalogService, 'getEntities'>;
  auth: Pick<AuthService, 'getOwnServiceCredentials'>;
  ttlSeconds?: number;
  now?: () => number;
}): CatalogProjectSource & CatalogUserSource {
  const ttl = (deps.ttlSeconds ?? 60) * 1000;
  const now = deps.now ?? Date.now;
  const users = async (email: string[] | typeof CATALOG_FILTER_EXISTS) => {
    const { items } = await deps.catalog.getEntities(
      {
        filter: { kind: 'User', 'spec.profile.email': email },
        // Only what the readers use: the whole profile would bring `spec.profile.picture`, which may be a photo as a data URL.
        fields: ['metadata.name', 'metadata.namespace', 'metadata.title', 'metadata.labels', 'spec.profile.email', 'spec.profile.displayName'],
      },
      { credentials: await deps.auth.getOwnServiceCredentials() },
    );
    return items as unknown as CatalogUser[];
  };
  let missed: { expires: number; value: Promise<CatalogUser[]> } | undefined;
  const missedUsers = () => {
    if (missed && missed.expires > now()) return missed.value;
    const value = users(CATALOG_FILTER_EXISTS).then(all =>
      all.filter(u => typeof u.spec?.profile?.email === 'string' && missedByEmailQuery(u.spec.profile.email)),
    );
    missed = { expires: now() + ttl, value };
    value.catch(() => {
      missed = undefined;
    });
    return value;
  };
  return {
    async listAnnotated(annotation) {
      const { items } = await deps.catalog.getEntities(
        {
          filter: { [`metadata.annotations.${annotation}`]: CATALOG_FILTER_EXISTS },
          fields: ['kind', 'metadata.name', 'metadata.namespace', 'metadata.title', 'metadata.annotations', 'spec.owner'],
        },
        { credentials: await deps.auth.getOwnServiceCredentials() },
      );
      return items as unknown as AnnotatedEntity[];
    },
    async findUsersByEmail(emails) {
      if (emails.length === 0) return [];
      const wanted = new Set(emails.map(normalizeEmail));
      const [queried, others] = await Promise.all([users(emails), missedUsers()]);
      const found = new Map(queried.map(u => [refOf(u), u]));
      for (const u of others) {
        if (wanted.has(normalizeEmail(u.spec!.profile!.email!))) found.set(refOf(u), u);
      }
      return [...found.values()];
    },
  };
}

/** Finds catalog User entities by `spec.profile.email` (the `catalog` directory, Backstage notifications). */
export interface CatalogUserSource {
  findUsersByEmail(emails: string[]): Promise<CatalogUser[]>;
}

/**
 * The catalog is a plugin-scoped service, while gcp-core lives in the root context: the first plugin that receives
 * gcp-core attaches its catalog client here (`gcpCoreServiceRef` factory). Until then a read is UPSTREAM_UNAVAILABLE.
 */
export function createDeferredCatalogSource(): CatalogProjectSource &
  CatalogUserSource & { attach(source: CatalogProjectSource & CatalogUserSource): void } {
  let source: (CatalogProjectSource & CatalogUserSource) | undefined;
  const missing = () => Promise.reject(new GcpCoreError('UPSTREAM_UNAVAILABLE', 'The Backstage catalog is not available to gcp-core yet'));
  return {
    attach(s) {
      source ??= s;
    },
    listAnnotated(annotation) {
      return source ? source.listAnnotated(annotation) : missing();
    },
    findUsersByEmail(emails) {
      return source ? source.findUsersByEmail(emails) : missing();
    },
  };
}
