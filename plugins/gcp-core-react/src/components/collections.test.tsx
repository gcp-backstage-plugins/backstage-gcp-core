/**
 * The tables and lists of the kit when their data changes in place (#147): a filter, a sort, a page, a refresh, an
 * entry that arrives at the top. The id of a row or of an option is the id of what it shows, never its position.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TestApiProvider } from '@backstage/test-utils';
import type { AuditEntry } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { AuditLogTable, gcpCoreApiRef, PeriodSelector, ProjectPicker } from '../index';

const entry = (id: number | undefined, actor: string, dryRun = false): AuditEntry => ({
  ...(id === undefined ? {} : { id }),
  actor,
  action: 'grant',
  target: 'demo',
  dryRun,
});
const [ann, bob, cat, dan] = ['ann', 'bob', 'cat', 'dan'].map((name, i) => entry(i + 1, name));

/** The actors of the rows, in the order shown (the header row is left out). */
const actors = () =>
  within(screen.getByRole('grid', { name: 'Audit log' }))
    .getAllByRole('row')
    .slice(1)
    .map(row => within(row).getAllByRole('gridcell')[0].textContent);

/** Every change a page of audit rows can make to a table that stays on screen. */
const CHANGES: Array<[string, AuditEntry[], AuditEntry[]]> = [
  ['a filter', [ann, bob, cat], [cat]],
  ['a filter taken off', [cat], [ann, bob, cat]],
  ['a sort', [ann, bob, cat], [cat, ann, bob]],
  ['the next page', [ann, bob], [cat, dan]],
  ['an entry inserted at the top', [ann, bob], [dan, ann, bob]],
  ['an entry removed in the middle', [ann, bob, cat], [ann, cat]],
  ['a refresh with the same entries', [ann, bob], [{ ...ann }, { ...bob }]],
];

/** The same entries, with each way a row can lack an id of its own. */
const IDS: Array<[string, (e: AuditEntry) => AuditEntry]> = [
  ['its own id', e => e],
  ['no id', ({ id: _id, ...rest }) => rest],
  ['an id another entry has too', e => ({ ...e, id: 7 })],
  ['an id given as text', e => ({ ...e, id: String(e.id) as unknown as number })],
];

describe.each(IDS)('AuditLogTable, entries with %s', (_name, shape) => {
  it.each(CHANGES)('follows %s', (_change, before, after) => {
    const { rerender } = render(<AuditLogTable entries={before.map(shape)} />);
    expect(actors()).toEqual(before.map(e => e.actor));
    rerender(<AuditLogTable entries={after.map(shape)} />);
    expect(actors()).toEqual(after.map(e => e.actor));
    // And back again: an entry that left can return.
    rerender(<AuditLogTable entries={before.map(shape)} />);
    expect(actors()).toEqual(before.map(e => e.actor));
  });
});

describe('AuditLogTable', () => {
  it('shows entries that are alike in every way, each on its row', () => {
    const twin = entry(undefined, 'ann');
    const { rerender } = render(<AuditLogTable entries={[twin, { ...twin }, entry(undefined, 'bob')]} />);
    expect(actors()).toEqual(['ann', 'ann', 'bob']);
    rerender(<AuditLogTable entries={[{ ...twin }]} />);
    expect(actors()).toEqual(['ann']);
    rerender(<AuditLogTable entries={[entry(undefined, 'cat'), twin, { ...twin }, { ...twin }]} />);
    expect(actors()).toEqual(['cat', 'ann', 'ann', 'ann']);
  });

  it('shows what an entry holds after a refresh that changed it', () => {
    const { rerender } = render(<AuditLogTable entries={[entry(1, 'ann', true)]} />);
    expect(screen.getByText('shadow')).toBeInTheDocument();
    rerender(<AuditLogTable entries={[entry(1, 'ann', false)]} />);
    expect(screen.getByText('applied')).toBeInTheDocument();
    expect(screen.queryByText('shadow')).not.toBeInTheDocument();
  });

  it('goes to the empty state and back', () => {
    const { rerender } = render(<AuditLogTable entries={[ann, bob]} />);
    rerender(<AuditLogTable entries={[]} />);
    expect(screen.getByText('No audit entries')).toBeInTheDocument();
    rerender(<AuditLogTable entries={[bob, ann]} />);
    expect(actors()).toEqual(['bob', 'ann']);
  });
});

async function options(trigger: HTMLElement) {
  fireEvent.click(trigger);
  const listbox = await screen.findByRole('listbox');
  const found = within(listbox).getAllByRole('option').map(o => o.textContent);
  fireEvent.keyDown(listbox, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());
  return found;
}

describe('PeriodSelector', () => {
  const period = (id: string) => ({ id, label: `Period ${id}` });

  it('follows periods that change in place, and shows one given twice once', async () => {
    const { rerender } = render(<PeriodSelector value="b" onChange={jest.fn()} periods={[period('a'), period('b')]} />);
    const trigger = screen.getByRole('button', { name: /Period/ });
    expect(await options(trigger)).toEqual(['Period a', 'Period b']);
    rerender(<PeriodSelector value="b" onChange={jest.fn()} periods={[period('c'), period('b'), period('a'), period('b')]} />);
    expect(await options(trigger)).toEqual(['Period c', 'Period b', 'Period a']);
    expect(trigger).toHaveTextContent('Period b');
  });
});

describe('ProjectPicker', () => {
  const project = (projectId: string) => ({
    projectId,
    displayName: projectId.toUpperCase(),
    labels: {},
    accessLevel: 'configure' as const,
    accessSource: 'simulated',
  });
  const picker = (api: object, minLevel: 'read' | 'configure') => (
    <TestApiProvider apis={[[gcpCoreApiRef, api]]}>
      <ProjectPicker value="demo-b" minLevel={minLevel} onChange={jest.fn()} />
    </TestApiProvider>
  );

  it('follows the projects of another level, and shows one the backend lists twice once', async () => {
    const api = {
      getMyProjects: jest.fn(async (level: string) =>
        (level === 'read' ? ['demo-a', 'demo-b'] : ['demo-c', 'demo-b', 'demo-b']).map(project),
      ),
    };
    const { rerender } = render(picker(api, 'read'));
    const trigger = await screen.findByRole('button', { name: /GCP project/ });
    expect(await options(trigger)).toEqual(['Select a project', 'DEMO-A (demo-a)', 'DEMO-B (demo-b)']);
    rerender(picker(api, 'configure'));
    await waitFor(() => expect(api.getMyProjects).toHaveBeenCalledTimes(2));
    expect(await options(trigger)).toEqual(['Select a project', 'DEMO-C (demo-c)', 'DEMO-B (demo-b)']);
    expect(trigger).toHaveTextContent('DEMO-B (demo-b)');
  });
});
