import { mockCredentials, mockServices } from '@backstage/backend-test-utils';
import { CATALOG_FILTER_EXISTS } from '@backstage/catalog-client';
import { createUserIdentityResolver } from './index';

/**
 * A catalog `getEntities` for User e-mails, matching as the catalog backend does: stored values are lowercased, never
 * trimmed nor stripped of a prefix, and a value longer than 200 characters is only found by an existence filter
 * (`@backstage/plugin-catalog-backend` 4.1.0, `buildEntitySearch` and `applyPredicateEntityFilterToQuery`).
 */
const claimants = (entities: Record<string, any>) =>
  jest.fn(async ({ filter }: { filter: Record<string, any> }) => {
    const wanted = filter['spec.profile.email'];
    const matches = (stored: unknown) =>
      typeof stored === 'string' &&
      (wanted === CATALOG_FILTER_EXISTS ||
        (stored.length <= 200 && [wanted].flat().some((e: string) => e.toLowerCase() === stored.toLowerCase())));
    return {
      items: Object.entries(entities)
        .filter(([ref, e]) => ref.startsWith('user:') && matches(e?.spec?.profile?.email))
        .map(([ref, e]) => {
          const [ns, name] = ref.slice('user:'.length).split('/');
          return { kind: 'User', metadata: { namespace: ns, name }, spec: e.spec };
        }),
    };
  });

function setup(entities: Record<string, any>) {
  const getEntitiesByRefs = jest.fn(async ({ entityRefs }: { entityRefs: string[] }) => ({
    items: entityRefs.map(r => entities[r]),
  }));
  const userInfo = {
    getUserInfo: jest.fn(async () => ({
      userEntityRef: 'user:default/Jane',
      ownershipEntityRefs: ['user:default/jane', 'group:default/team-a', 'group:default/team-b'],
    })),
  };
  const resolver = createUserIdentityResolver({
    userInfo,
    catalog: { getEntitiesByRefs, getEntities: claimants(entities) } as any,
    auth: mockServices.auth(),
  });
  return { resolver, getEntitiesByRefs, userInfo };
}

describe('createUserIdentityResolver', () => {
  it('returns the lowercased user e-mail, group e-mails and ownership refs, cached', async () => {
    const { resolver, userInfo } = setup({
      'user:default/jane': { spec: { profile: { email: 'Jane@Example.com' } } },
      'group:default/team-a': { spec: { profile: { email: 'Team-A@example.com' } } },
      'group:default/team-b': { spec: {} },
    });
    const creds = mockCredentials.user('user:default/jane');
    const id = await resolver.resolve(creds);
    expect(id).toEqual({
      email: 'jane@example.com',
      userEntityRef: 'user:default/jane',
      ownershipEntityRefs: ['user:default/jane', 'group:default/team-a', 'group:default/team-b'],
      groupEmails: ['team-a@example.com'],
      userGroups: ['team-a@example.com', 'user:default/jane', 'group:default/team-a', 'group:default/team-b'],
    });
    await resolver.resolve(creds);
    expect(userInfo.getUserInfo).toHaveBeenCalledTimes(1);
  });

  // #40 item 1: the resolver applies the suite's e-mail format, not a mere `@` check.
  it.each(['jane doe@example.com', 'jane@example', '[x](//evil.example)@example.com'])(
    'does not resolve a user whose catalog e-mail has an @ but not the suite format (%j)',
    async email => {
      const { resolver } = setup({ 'user:default/jane': { spec: { profile: { email } } } });
      await expect(resolver.resolve(mockCredentials.user('user:default/jane'))).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    },
  );

  it('rejects a user without e-mail and a non-user principal', async () => {
    const { resolver } = setup({ 'user:default/jane': { spec: {} } });
    await expect(resolver.resolve(mockCredentials.user('user:default/jane'))).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(resolver.resolve(mockCredentials.service() as any)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
});

// #39: an e-mail present but outside the suite's format is not "no e-mail"; the operator sees which address was
// ignored, once.
describe('createUserIdentityResolver: e-mails outside the suite format', () => {
  const withLogger = (entities: Record<string, any>, ttlSeconds?: number) => {
    const logger = { warn: jest.fn() };
    const getEntitiesByRefs = jest.fn(async ({ entityRefs }: { entityRefs: string[] }) => ({ items: entityRefs.map(r => entities[r]) }));
    const resolver = createUserIdentityResolver({
      userInfo: {
        getUserInfo: jest.fn(async () => ({ userEntityRef: 'user:default/jane', ownershipEntityRefs: ['user:default/jane', 'group:default/team-a'] })),
      },
      catalog: { getEntitiesByRefs, getEntities: claimants(entities) } as any,
      auth: mockServices.auth(),
      logger,
      ttlSeconds,
    });
    return { resolver, logger };
  };

  it.each(['john-@example.com', '-john@example.com', 'john+@example.com', 'john b@example.com'])(
    'refuses %j as outside the format, not as missing, and logs it once',
    async email => {
      const { resolver, logger } = withLogger({ 'user:default/jane': { spec: { profile: { email } } } });
      const creds = mockCredentials.user('user:default/jane');
      const err = await resolver.resolve(creds).catch(e => e);
      expect(err).toMatchObject({ code: 'UNAUTHENTICATED' });
      expect(err.message).toMatch(/outside the suite's e-mail format/);
      expect(err.message).not.toMatch(/no e-mail/);
      await resolver.resolve(creds).catch(() => undefined);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/outside the suite's e-mail format/), {
        source: 'identity',
        email: email.includes(' ') ? '<not an address>' : email,
      });
    },
  );

  it.each([undefined, '', '  ', 42])('a missing or blank e-mail (%j) is still "no e-mail", nothing logged', async email => {
    const { resolver, logger } = withLogger({ 'user:default/jane': { spec: { profile: { email } } } });
    const err = await resolver.resolve(mockCredentials.user('user:default/jane')).catch(e => e);
    expect(err).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(err.message).toMatch(/no e-mail in the catalog/);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('a group e-mail outside the format is dropped and logged once, the user still resolves', async () => {
    const { resolver, logger } = withLogger(
      { 'user:default/jane': { spec: { profile: { email: 'jane@example.com' } } }, 'group:default/team-a': { spec: { profile: { email: 'team-@example.com' } } } },
      0,
    );
    const creds = mockCredentials.user('user:default/jane');
    expect((await resolver.resolve(creds)).groupEmails).toEqual([]);
    expect((await resolver.resolve(creds)).groupEmails).toEqual([]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), { source: 'identity', email: 'team-@example.com' });
  });

  it('an IAM-prefixed refused e-mail is logged normalised, without the prefix', async () => {
    const { resolver, logger } = withLogger({ 'user:default/jane': { spec: { profile: { email: 'user:A-@Example.com' } } } });
    await resolver.resolve(mockCredentials.user('user:default/jane')).catch(() => undefined);
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), { source: 'identity', email: 'a-@example.com' });
  });
});

describe('createUserIdentityResolver: an ambiguous catalog e-mail is not an identity', () => {
  const jane = { 'user:default/jane': { spec: { profile: { email: 'Jane@Example.com' } } } };

  it('refuses the sign-in when another User entity carries the same e-mail, with its own message', async () => {
    const { resolver } = setup({ ...jane, 'user:default/jdoe': { spec: { profile: { email: 'jane@example.com' } } } });
    const err = await resolver.resolve(mockCredentials.user('user:default/jane')).catch(e => e);
    expect(err).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(err.message).toMatch(/more than one User entity/);
    expect(err.message).not.toMatch(/no e-mail|outside the suite/);
  });

  it('accepts a single entity (its own entity is not a second claimant), looked up with the normalised address', async () => {
    const { resolver } = setup(jane);
    const id = await resolver.resolve(mockCredentials.user('user:default/jane'));
    expect(id.email).toBe('jane@example.com');
  });

  it('does not count a claimant in another namespace as the same entity', async () => {
    const { resolver } = setup({ ...jane, 'user:other/jane': { spec: { profile: { email: 'jane@example.com' } } } });
    await expect(resolver.resolve(mockCredentials.user('user:default/jane'))).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it.each([
    ['blanks around it', ' jane@example.com '],
    ['a user: prefix', 'user:Jane@example.com'],
    ['blanks past the length the catalog indexes', `${' '.repeat(200)}jane@example.com`],
  ])('refuses when another entity stores the address with %s', async (_, stored) => {
    const { resolver } = setup({ ...jane, 'user:default/jdoe': { spec: { profile: { email: stored } } } });
    await expect(resolver.resolve(mockCredentials.user('user:default/jane'))).rejects.toThrow(/more than one User entity/);
  });

  it('refuses a canonical address too long to be searched when two entities carry it', async () => {
    const email = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(30)}.example.com`;
    const { resolver } = setup({
      'user:default/jane': { spec: { profile: { email } } },
      'user:default/jdoe': { spec: { profile: { email } } },
    });
    await expect(resolver.resolve(mockCredentials.user('user:default/jane'))).rejects.toThrow(/more than one User entity/);
  });

  it.each([' jane@example.com ', 'user:jane@example.com'])(
    'refuses when the own entity stores %j and another one the same address',
    async stored => {
      const { resolver } = setup({
        'user:default/jane': { spec: { profile: { email: stored } } },
        'user:default/jdoe': { spec: { profile: { email: 'jane@example.com' } } },
      });
      await expect(resolver.resolve(mockCredentials.user('user:default/jane'))).rejects.toThrow(/more than one User entity/);
    },
  );

  it.each([' jane@example.com ', 'user:jane@example.com'])('accepts a single entity that stores %j', async stored => {
    const { resolver } = setup({ 'user:default/jane': { spec: { profile: { email: stored } } } });
    await expect(resolver.resolve(mockCredentials.user('user:default/jane'))).resolves.toMatchObject({ email: 'jane@example.com' });
  });

  it('fails closed when the lookup itself fails (no identity, nothing cached)', async () => {
    const getEntities = claimants(jane).mockRejectedValueOnce(new Error('catalog down'));
    const resolver = createUserIdentityResolver({
      userInfo: { getUserInfo: async () => ({ userEntityRef: 'user:default/jane', ownershipEntityRefs: ['user:default/jane'] }) },
      catalog: { getEntitiesByRefs: async () => ({ items: [jane['user:default/jane']] }), getEntities } as any,
      auth: mockServices.auth(),
    });
    await expect(resolver.resolve(mockCredentials.user('user:default/jane'))).rejects.toThrow('catalog down');
    await expect(resolver.resolve(mockCredentials.user('user:default/jane'))).resolves.toMatchObject({ email: 'jane@example.com' });
  });
});
