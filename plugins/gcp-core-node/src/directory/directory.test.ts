import { createSimulatedDirectoryProvider, directoryFromLookup } from './index';

describe('directory', () => {
  it('simulated provider finds accounts case-insensitively', async () => {
    const d = createSimulatedDirectoryProvider();
    expect((await d.getAccount('ALICE@example.com'))?.displayName).toBe('Alice Example');
    expect(await d.getAccount('nobody@example.com')).toBeUndefined();
    expect((await d.getAccount('dave@example.com'))?.activity).toBe('inactive');
    expect(await d.getActivity('dave@example.com')).toBe('inactive');
    expect(await d.getActivity('nobody@example.com')).toBe('unknown');
  });

  it('getAccounts deduplicates, skips unknown e-mails and bounds concurrency', async () => {
    let inFlight = 0;
    let peak = 0;
    const d = directoryFromLookup(
      't',
      async email => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise(r => setTimeout(r, 1));
        inFlight--;
        return email.startsWith('x') ? undefined : { email, activity: 'active', attributes: {} };
      },
      2,
    );
    const out = await d.getAccounts(['b@example.com', 'A@example.com', 'a@example.com', 'x@example.com', 'c@example.com']);
    expect([...out.keys()]).toEqual(['a@example.com', 'b@example.com', 'c@example.com']);
    expect(peak).toBeLessThanOrEqual(2);
  });

  it('after a failed lookup, getAccounts starts no other one', async () => {
    const seen: string[] = [];
    const d = directoryFromLookup(
      't',
      async email => {
        seen.push(email);
        await new Promise(r => setTimeout(r, 1));
        if (email === 'a@example.com') throw new Error('down');
        return { email, activity: 'active', attributes: {} };
      },
      2,
    );
    await expect(d.getAccounts(Array.from('abcdefgh', c => `${c}@example.com`))).rejects.toThrow('down');
    await new Promise(r => setTimeout(r, 30));
    expect(seen.length).toBeLessThanOrEqual(3);
  });
});
