import { DirectoryAccount, DirectoryActivity, normalizeEmail } from '@gcp-backstage/backstage-plugin-gcp-core-common';

/**
 * The adopter's people directory (HR system, IdP export, catalog), used to know whether a person is still active,
 * who their manager is and which attributes drive automatic rules (SUITE §4 directory). Implementations: `catalog`,
 * `http` (bearer, header, oauth2-client-credentials, optional second call), `google-workspace`, `ldap` and `simulated`.
 * A provider never logs a directory payload (SUITE §5 "Logs").
 */
export interface DirectoryProvider {
  readonly id: string;
  /** The account, or undefined when the directory does not know the e-mail; throws on an outage. */
  getAccount(email: string): Promise<DirectoryAccount | undefined>;
  /**
   * Never throws: `active` or `inactive` from a successful lookup naming the account, otherwise `unknown` (outage,
   * unknown e-mail, missing field). Gate purges and reclamation on `isConfirmedInactive`.
   */
  getActivity(email: string): Promise<DirectoryActivity>;
  /** Several accounts at once; unknown e-mails are absent from the map. Keys are lowercased e-mails. */
  getAccounts(emails: string[]): Promise<Map<string, DirectoryAccount>>;
}

/** Derives `getAccounts` from `getAccount` with bounded concurrency (default 8). */
export function directoryFromLookup(
  id: string,
  getAccount: (email: string) => Promise<DirectoryAccount | undefined>,
  concurrency = 8,
): DirectoryProvider {
  const get = (email: string) => getAccount(normalizeEmail(email));
  return {
    id,
    getAccount: get,
    async getActivity(email) {
      try {
        return (await get(email))?.activity ?? 'unknown';
      } catch {
        return 'unknown';
      }
    },
    async getAccounts(emails) {
      const unique = [...new Set(emails.map(normalizeEmail))];
      const out = new Map<string, DirectoryAccount>();
      let next = 0;
      // One failure rejects the batch: the lookups not started yet are dropped.
      let failed = false;
      const worker = async () => {
        while (!failed && next < unique.length) {
          const email = unique[next++];
          try {
            const account = await get(email);
            if (account) out.set(email, account);
          } catch (err) {
            failed = true;
            throw err;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, worker));
      return new Map([...out.entries()].sort(([a], [b]) => a.localeCompare(b)));
    },
  };
}

/** Deterministic default fixture of the simulated directory. */
export const DEFAULT_SIMULATED_ACCOUNTS: DirectoryAccount[] = [
  { email: 'alice@example.com', displayName: 'Alice Example', activity: 'active', managerEmail: 'carol@example.com', attributes: { roleCode: 'DEV', department: 'Engineering' } },
  { email: 'bob@example.com', displayName: 'Bob Example', activity: 'active', managerEmail: 'carol@example.com', attributes: { roleCode: 'DATA', department: 'Analytics' } },
  { email: 'carol@example.com', displayName: 'Carol Example', activity: 'active', attributes: { roleCode: 'MGR', department: 'Engineering' } },
  { email: 'dave@example.com', displayName: 'Dave Example', activity: 'inactive', managerEmail: 'carol@example.com', attributes: { roleCode: 'DEV', department: 'Engineering' } },
];

/** In-memory directory for development and tests. */
export function createSimulatedDirectoryProvider(accounts: DirectoryAccount[] = DEFAULT_SIMULATED_ACCOUNTS): DirectoryProvider {
  const byEmail = new Map(accounts.map(a => [normalizeEmail(a.email), { ...a, email: normalizeEmail(a.email) }]));
  return directoryFromLookup('simulated', async email => byEmail.get(email));
}

export * from './real';
export * from './googleWorkspace';
export * from './ldap';
