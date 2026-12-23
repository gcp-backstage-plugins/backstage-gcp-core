/**
 * The kit is drawn with `@backstage/ui` (SUITE §8): its controls, its tokens, and the semantics the sibling plugins
 * rely on (roles, names, `data-status`). Interaction goes through what a user clicks, not through the DOM of one
 * control implementation.
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { TestApiProvider } from '@backstage/test-utils';
import { fetchApiRef } from '@backstage/core-plugin-api';
import {
  AuditLogTable,
  CsvExportButton,
  cssVar,
  EmptyState,
  gcpCoreApiRef,
  gcpSuiteTokens,
  KpiTile,
  PeriodSelector,
  ProjectPicker,
  ShadowModeBadge,
  StatusChip,
} from '../index';

/** The library puts its public class name (`bui-Button`) on every element it draws. */
const bui = (name: string) => document.querySelector(`[class*="${name}"]`);

const projects = ['demo-a', 'demo-b'].map(projectId => ({
  projectId,
  displayName: projectId.toUpperCase(),
  labels: {},
  accessLevel: 'configure' as const,
  accessSource: 'simulated',
}));

/** Opens a `@backstage/ui` select and picks an option by its text. */
async function choose(trigger: HTMLElement, option: RegExp) {
  fireEvent.click(trigger);
  fireEvent.click(
    within(await screen.findByRole('listbox')).getByRole('option', {
      name: option,
    }),
  );
}

describe('theme', () => {
  it('keeps the exported tokens and takes shape and type from the library', () => {
    expect(gcpSuiteTokens.radius).toBe('var(--bui-radius-3, 8px)');
    expect(gcpSuiteTokens.fontFamily).toContain('var(--bui-font-regular');
    expect(gcpSuiteTokens.monoFontFamily).toContain('var(--bui-font-monospace');
    expect(gcpSuiteTokens.rag.amber).toBe('#F29900');
    expect(cssVar('x', 'y')).toBe('var(--gcp-suite-x, y)');
  });
});

describe('presentational components use the library', () => {
  it.each([
    ['red', 'negative'],
    ['amber', 'warning'],
    ['green', 'positive'],
  ] as const)('StatusChip %s is a Badge in the %s tokens, still overridable', (status, tone) => {
    render(<StatusChip status={status} />);
    const chip = screen.getByRole('status');
    expect(chip.className).toContain('bui-Badge');
    expect(chip).toHaveAttribute('data-status', status);
    expect(chip.style.color).toBe(`var(--gcp-suite-rag-${status}, var(--bui-${tone}-fg-subdued, currentColor))`);
    expect(chip.style.backgroundColor).toBe(`var(--bui-${tone}-bg-subdued, transparent)`);
  });

  it('ShadowModeBadge is a Badge in the warning tokens and keeps its explanation', () => {
    render(<ShadowModeBadge shadowMode />);
    const badge = screen.getByText('Shadow mode');
    expect(badge.className).toContain('bui-Badge');
    expect(badge).toHaveAttribute('title', expect.stringContaining('not applied'));
    expect(badge.style.color).toBe('var(--gcp-suite-accent, var(--bui-warning-fg-subdued, currentColor))');
  });

  it('KpiTile is a Card that stays a region named by its label', () => {
    render(<KpiTile label="Seats used" value={42} status="amber" />);
    const tile = screen.getByRole('region', { name: 'Seats used' });
    expect(tile.className).toContain('bui-Card');
    expect(tile).toHaveTextContent('42');
    // The secondary colour of the library is 4.0:1 on a dark card: every line of a tile is written in the primary one.
    expect(tile.querySelector('[data-color="secondary"]')).toBeNull();
  });

  it('EmptyState is written with the library text styles', () => {
    render(<EmptyState title="Nothing here" description="Try another period" />);
    expect(screen.getByRole('heading', { level: 3, name: 'Nothing here' }).className).toContain('bui-Text');
    expect(screen.getByRole('note')).toHaveTextContent('Try another period');
  });

  it('AuditLogTable is a Table named "Audit log" with one column header per field', () => {
    render(
      <AuditLogTable
        entries={[
          {
            id: 1,
            actor: 'a@example.com',
            action: 'x',
            target: 't',
            dryRun: false,
          },
        ]}
      />,
    );
    const table = screen.getByRole('grid', { name: 'Audit log' });
    expect(table.className).toContain('bui-Table');
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map(h => h.textContent),
    ).toEqual(['When', 'Actor', 'Action', 'Target', 'Reason', 'Ticket', 'Mode']);
    expect(within(table).getByText('applied')).toBeInTheDocument();
  });
});

describe('controls use the library', () => {
  it('PeriodSelector is a Select that reports the chosen id', async () => {
    const onChange = jest.fn();
    render(<PeriodSelector value="7d" onChange={onChange} />);
    expect(bui('bui-Select')).not.toBeNull();
    const trigger = screen.getByRole('button', { name: /Period/ });
    expect(trigger).toHaveTextContent('Last 7 days');
    await choose(trigger, /Last 30 days/);
    expect(onChange).toHaveBeenCalledWith('30d');
  });

  it('ProjectPicker is a Select: it reports the project, and undefined when cleared', async () => {
    const api = { getMyProjects: jest.fn(async () => projects) };
    const onChange = jest.fn();
    const picker = (value?: string) => (
      <TestApiProvider apis={[[gcpCoreApiRef, api]]}>
        <ProjectPicker value={value} onChange={onChange} />
      </TestApiProvider>
    );
    const { rerender } = render(picker());
    const trigger = await screen.findByRole('button', { name: /GCP project/ });
    expect(trigger).toHaveTextContent('Select a project');
    await choose(trigger, /DEMO-B \(demo-b\)/);
    expect(onChange).toHaveBeenLastCalledWith(projects[1]);
    rerender(picker('demo-b'));
    expect(trigger).toHaveTextContent('DEMO-B (demo-b)');
    await choose(trigger, /Select a project/);
    expect(onChange).toHaveBeenLastCalledWith(undefined);
  });

  it('ProjectPicker announces loading, then an empty perimeter', async () => {
    const api = { getMyProjects: jest.fn(async () => []) };
    render(
      <TestApiProvider apis={[[gcpCoreApiRef, api]]}>
        <ProjectPicker onChange={jest.fn()} />
      </TestApiProvider>,
    );
    expect(screen.getByText('Loading projects…').closest('[aria-busy="true"]')).not.toBeNull();
    expect(await screen.findByRole('note')).toHaveTextContent('No project available at this access level.');
  });

  it('CsvExportButton is a Button that cannot be pressed twice while it exports', async () => {
    let answer: (res: Response) => void = () => {};
    const fetchApi = {
      fetch: jest.fn(() => new Promise<Response>(resolve => (answer = resolve))),
    };
    render(
      <TestApiProvider apis={[[fetchApiRef, fetchApi]]}>
        <CsvExportButton url="/api/x.csv" filename="x.csv" />
      </TestApiProvider>,
    );
    const button = screen.getByRole('button', { name: 'Export CSV' });
    expect(button.className).toContain('bui-Button');
    fireEvent.click(button);
    fireEvent.click(button);
    expect(button).toHaveTextContent('Exporting…');
    expect(fetchApi.fetch).toHaveBeenCalledTimes(1);
    answer({ ok: false, status: 500 } as Response);
    expect(await screen.findByRole('alert')).toHaveTextContent('Export failed, try again.');
    expect(button).toHaveTextContent('Export CSV');
  });
});
