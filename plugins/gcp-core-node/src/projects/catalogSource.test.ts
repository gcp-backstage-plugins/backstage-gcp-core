import { mockServices } from '@backstage/backend-test-utils';
import { CATALOG_FILTER_EXISTS } from '@backstage/catalog-client';
import { createCatalogDirectoryProvider } from '../directory/real';
import { createCatalogServiceProjectSource } from './catalogSource';

const user = (name: string, email: string) => ({ kind: 'User', metadata: { name }, spec: { profile: { email } } });

/** A canonical address longer than what the catalog indexes for search. */
const LONG = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(30)}.example.com`;

/** Matches as the catalog backend does: lowercase only, no trimming, no prefix removal, nothing over 200 characters. */
function setup(users: ReturnType<typeof user>[]) {
  const getEntities = jest.fn(async ({ filter }: any) => {
    const wanted = filter['spec.profile.email'];
    return {
      items: users.filter(
        u =>
          wanted === CATALOG_FILTER_EXISTS ||
          (u.spec.profile.email.length <= 200 && [wanted].flat().includes(u.spec.profile.email.toLowerCase())),
      ),
    };
  });
  let time = 0;
  const source = createCatalogServiceProjectSource({
    catalog: { getEntities } as any,
    auth: mockServices.auth(),
    now: () => time,
  });
  return { source, getEntities, users, advance: (ms: number) => (time += ms) };
}

const scans = (getEntities: jest.Mock) =>
  getEntities.mock.calls.filter(([r]) => r.filter['spec.profile.email'] === CATALOG_FILTER_EXISTS).length;

describe('createCatalogServiceProjectSource.findUsersByEmail', () => {
  it.each([' jane@example.com ', 'user:jane@example.com'])(
    'returns the entity storing %j too, so the directory does not resolve the shared address',
    async stored => {
      const { source } = setup([user('jane', 'jane@example.com'), user('jdoe', stored)]);
      const found = await source.findUsersByEmail(['jane@example.com']);
      expect(found.map(u => u.metadata.name).sort()).toEqual(['jane', 'jdoe']);
      await expect(createCatalogDirectoryProvider(source).getAccount('jane@example.com')).resolves.toBeUndefined();
    },
  );

  it('returns every entity carrying a canonical address too long to be searched', async () => {
    expect(LONG.length).toBeGreaterThan(200);
    const { source } = setup([user('jane', LONG), user('jdoe', LONG)]);
    await expect(source.findUsersByEmail([LONG])).resolves.toHaveLength(2);
    await expect(createCatalogDirectoryProvider(source).getAccount(LONG)).resolves.toBeUndefined();
  });

  it('asks the catalog for the fields its readers use, never the whole profile or the picture', async () => {
    const { source, getEntities } = setup([user('jane', 'jane@example.com')]);
    await source.findUsersByEmail(['jane@example.com']);
    expect(getEntities).toHaveBeenCalledTimes(2);
    for (const [request] of getEntities.mock.calls) {
      expect([...request.fields].sort()).toEqual([
        'metadata.labels',
        'metadata.name',
        'metadata.namespace',
        'metadata.title',
        'spec.profile.displayName',
        'spec.profile.email',
      ]);
    }
  });

  it('does not return an entity twice, nor one with another address', async () => {
    const { source } = setup([user('jane', ' Jane@example.com'), user('john', ' john@example.com')]);
    const found = await source.findUsersByEmail(['jane@example.com']);
    expect(found.map(u => u.metadata.name)).toEqual(['jane']);
  });

  it('lists the User entities once per cache period, and reads them again after it', async () => {
    const { source, getEntities, users, advance } = setup([user('jane', 'jane@example.com')]);
    await Promise.all([source.findUsersByEmail(['jane@example.com']), source.findUsersByEmail(['john@example.com'])]);
    expect(scans(getEntities)).toBe(1);
    users.push(user('jdoe', 'jane@example.com '));
    advance(60_001);
    await expect(source.findUsersByEmail(['jane@example.com'])).resolves.toHaveLength(2);
    expect(scans(getEntities)).toBe(2);
  });

  it('does not keep a failed listing', async () => {
    const { source, getEntities } = setup([user('jane', ' jane@example.com')]);
    getEntities.mockRejectedValueOnce(new Error('catalog down')).mockRejectedValueOnce(new Error('catalog down'));
    await expect(source.findUsersByEmail(['jane@example.com'])).rejects.toThrow('catalog down');
    await expect(source.findUsersByEmail(['jane@example.com'])).resolves.toHaveLength(1);
  });
});
