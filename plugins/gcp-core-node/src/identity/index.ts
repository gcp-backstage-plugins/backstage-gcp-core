import type { AuthService, BackstageCredentials, LoggerService, UserInfoService } from '@backstage/backend-plugin-api';
import type { CatalogService } from '@backstage/plugin-catalog-node';
import { GcpCoreError, isValidEmail, normalizeEmail } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { createRefusedEmailLog } from '../helpers/refusedEmails';

/** Who is calling, as the suite's resolvers need it (SUITE §5 "Identity": the lowercased e-mail is the key). */
export interface SuiteUserIdentity {
  /** Lowercased e-mail from the user entity `spec.profile.email`. */
  email: string;
  userEntityRef: string;
  /** Catalog refs the user owns through (user + groups), lowercased. */
  ownershipEntityRefs: string[];
  /** Lowercased e-mails of the group entities among `ownershipEntityRefs` that have `spec.profile.email`. */
  groupEmails: string[];
  /** What to pass as `userGroups` to a `GcpProjectAccessResolver`: group e-mails then ownership refs. */
  userGroups: string[];
}

/** Turns request credentials into the e-mail and groups the access resolvers need. */
export interface UserIdentityResolver {
  resolve(credentials: BackstageCredentials): Promise<SuiteUserIdentity>;
}

/**
 * Resolves the signed-in user with `coreServices.userInfo` (https://backstage.io/docs/backend-system/core-services/user-info)
 * and the catalog (`catalogServiceRef`, https://backstage.io/docs/features/software-catalog/) for the e-mails of
 * the user and group entities (`spec.profile.email`, https://backstage.io/docs/features/software-catalog/descriptor-format#kind-user).
 * Answers are cached for `ttlSeconds` (default 60). A user whose catalog e-mail is outside the suite's format
 * (`isValidEmail`) is refused with its own message, distinct from "no e-mail"; a group e-mail outside it is dropped.
 * Either address is logged once through `logger` (a warning, the address through `logField`). An e-mail that more
 * than one User entity carries is not an identity: the sign-in is refused, as the `catalog` directory does not
 * resolve it either. Trust: the key comes from the catalog (HOW_TO_INTEGRATE.md).
 */
export function createUserIdentityResolver(options: {
  userInfo: UserInfoService;
  catalog: Pick<CatalogService, 'getEntitiesByRefs' | 'getEntities'>;
  auth: Pick<AuthService, 'getOwnServiceCredentials'>;
  ttlSeconds?: number;
  now?: () => number;
  /** Where an e-mail outside the suite's format is reported (once per address); optional. */
  logger?: Pick<LoggerService, 'warn'>;
}): UserIdentityResolver {
  const ttl = (options.ttlSeconds ?? 60) * 1000;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { expires: number; value: Promise<SuiteUserIdentity> }>();
  const refused = createRefusedEmailLog('identity', options.logger);

  const load = async (credentials: BackstageCredentials): Promise<SuiteUserIdentity> => {
    const info = await options.userInfo.getUserInfo(credentials);
    const userRef = info.userEntityRef.toLowerCase();
    const ownership = [...new Set(info.ownershipEntityRefs.map(r => r.toLowerCase()))];
    const refs = [...new Set([userRef, ...ownership.filter(r => r.startsWith('group:'))])];
    const { items } = await options.catalog.getEntitiesByRefs(
      { entityRefs: refs, fields: ['kind', 'metadata.name', 'metadata.namespace', 'spec.profile.email'] },
      { credentials: await options.auth.getOwnServiceCredentials() },
    );
    // The e-mail of entity i, normalised: `absent` when there is none (or a blank one), `refused` when it is outside
    // the suite's format (logged once).
    const emailOf = (i: number): string | 'absent' | 'refused' => {
      const raw = (items[i]?.spec as any)?.profile?.email;
      if (typeof raw !== 'string' || raw.trim() === '') return 'absent';
      const email = normalizeEmail(raw);
      if (isValidEmail(email)) return email;
      refused(raw);
      return 'refused';
    };
    const email = emailOf(0);
    if (email === 'absent') {
      throw new GcpCoreError('UNAUTHENTICATED', 'The signed-in user has no e-mail in the catalog (spec.profile.email)', {
        userEntityRef: userRef,
      });
    }
    if (email === 'refused') {
      throw new GcpCoreError(
        'UNAUTHENTICATED',
        "The signed-in user's catalog e-mail (spec.profile.email) is outside the suite's e-mail format",
        { userEntityRef: userRef },
      );
    }
    const claimants = await options.catalog.getEntities(
      {
        filter: { kind: 'User', 'spec.profile.email': [...new Set([email, String((items[0]?.spec as any).profile.email).trim()])] },
        fields: ['kind', 'metadata.name', 'metadata.namespace', 'spec.profile.email'],
      },
      { credentials: await options.auth.getOwnServiceCredentials() },
    );
    const refOf = (e: { kind?: string; metadata: { name: string; namespace?: string } }) =>
      `${(e.kind ?? 'User').toLowerCase()}:${(e.metadata.namespace ?? 'default').toLowerCase()}/${e.metadata.name.toLowerCase()}`;
    const others = claimants.items.filter(e => refOf(e) !== userRef && normalizeEmail(String((e.spec as any)?.profile?.email ?? '')) === email);
    if (others.length > 0) {
      throw new GcpCoreError(
        'UNAUTHENTICATED',
        "The signed-in user's catalog e-mail (spec.profile.email) is carried by more than one User entity",
        { userEntityRef: userRef },
      );
    }
    const groupEmails = [...new Set(refs.slice(1).map((_, i) => emailOf(i + 1)).filter(e => e !== 'absent' && e !== 'refused'))].sort();
    return {
      email,
      userEntityRef: userRef,
      ownershipEntityRefs: ownership,
      groupEmails,
      userGroups: [...groupEmails, ...ownership],
    };
  };

  return {
    resolve(credentials) {
      const principal = (credentials.principal as { userEntityRef?: string }).userEntityRef;
      if (!principal) {
        return Promise.reject(new GcpCoreError('UNAUTHENTICATED', 'A signed-in user is required'));
      }
      const key = principal.toLowerCase();
      const hit = cache.get(key);
      if (hit && hit.expires > now()) return hit.value;
      const value = load(credentials);
      cache.set(key, { expires: now() + ttl, value });
      value.catch(() => cache.delete(key));
      return value;
    },
  };
}
