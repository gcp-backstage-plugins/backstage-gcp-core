/** Follow-ups of the move to `@backstage/ui` (#101): what a phone, a dark theme and a form need from the kit. */
// Reads the adopter's template from disk: this test runs in Node and is not part of the web bundle.
/* eslint-disable no-restricted-imports */
import { readFileSync } from 'fs';
import { join } from 'path';
/* eslint-enable no-restricted-imports */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { TestApiProvider } from '@backstage/test-utils';
import { fetchApiRef } from '@backstage/core-plugin-api';
import { AuditLogTable, BreakableText, CsvExportButton, KpiTile, RequiredSelect, ShadowModeBadge, StatusChip } from '../index';

const entry = { id: 1, actor: 'first.last@team.example.com', action: 'x', target: 'bigquery.googleapis.com', dryRun: false };

/** The text between two places where a line may break. */
const segments = (el: Element) => el.innerHTML.split('<wbr>');

describe('AuditLogTable dates', () => {
  const at = '2026-03-04T05:06:07.000Z';
  // The type says `Date`; over REST the value arrives as a string. Both are shown the same way.

  it.each([
    ['a Date', new Date(at)],
    ['the string of the REST API', at as unknown as Date],
  ])('shows %s in local time with its zone, and the exact UTC time beside it, without a tooltip', (_name, occurredAt) => {
    render(<AuditLogTable entries={[{ ...entry, occurredAt }]} />);
    const time = document.querySelector('time')!;
    expect(time).toHaveAttribute('dateTime', at);
    const local = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long' }).format(new Date(at));
    expect(time).toHaveTextContent(local);
    // In the text of the cell, so that touch, keyboard and screen readers reach it.
    expect(time.closest('[role="rowheader"]')).toHaveTextContent('2026-03-04 05:06:07 UTC');
  });

  it('keeps the milliseconds of the UTC time when there are some', () => {
    render(<AuditLogTable entries={[{ ...entry, occurredAt: '2026-03-04T05:06:07.089Z' as unknown as Date }]} />);
    expect(document.querySelector('time')).toHaveTextContent('2026-03-04 05:06:07.089 UTC');
  });

  it('shows a value that is no date as it is, without failing', () => {
    render(<AuditLogTable entries={[{ ...entry, occurredAt: 'not a date' as any }]} />);
    expect(screen.getByText('not a date')).toBeInTheDocument();
    expect(document.querySelector('time')).toBeNull();
  });

  it('may break an address and a service name after . @ and -', () => {
    render(<AuditLogTable entries={[entry]} />);
    const cell = screen.getByText(entry.actor, { exact: false, selector: 'span' });
    expect(segments(cell)).toEqual(['first.', 'last@', 'team.', 'example.', 'com']);
  });
});

describe('BreakableText', () => {
  it('keeps the text, and allows a break only after . @ and -', () => {
    render(<BreakableText text="a-b.c@d_e/f" />);
    const el = screen.getByText('a-b.c@d_e/f');
    expect(segments(el)).toEqual(['a-', 'b.', 'c@', 'd_e/f']);
    // A word longer than its column is cut rather than pushing the page sideways.
    expect(el.style.overflowWrap).toBe('anywhere');
  });

  it('adds nothing after a last separator', () => {
    render(<BreakableText text="end." />);
    expect(screen.getByText('end.').querySelector('wbr')).toBeNull();
  });
});

describe('StatusChip', () => {
  const chip = () => screen.getByRole('status');
  const LONG = 'PENDING_APPROVAL_BY_THE_PLATFORM_TEAM';

  it('keeps a short label on one line, as before', () => {
    render(<StatusChip status="green" label="No drift" />);
    expect(chip().style.whiteSpace).toBe('nowrap');
    expect(chip().style.height).toBe('');
  });

  it.each([
    ['a very long label', <StatusChip status="amber" label={LONG} />],
    ['`wrap`', <StatusChip status="amber" label="Pending MR" wrap />],
  ])('wraps with %s, long words included, and grows with its lines', (_name, element) => {
    render(element);
    expect(chip().style.whiteSpace).toBe('normal');
    expect(chip().style.overflowWrap).toBe('anywhere');
    expect(chip().style.maxWidth).toBe('100%');
    expect(chip().style.height).toBe('auto');
  });

  it('`wrap={false}` keeps a long label on one line', () => {
    render(<StatusChip status="amber" label={LONG} wrap={false} />);
    expect(chip().style.whiteSpace).toBe('nowrap');
  });
});

describe('KpiTile on a phone', () => {
  it('writes the figure smaller than the 48 px title, and never wider than the page', () => {
    render(<KpiTile label="Spend" value="1 234 567.89 EUR" />);
    const value = screen.getByText('1 234 567.89 EUR');
    expect(value.getAttribute('data-variant')).toMatch(/^title-(small|x-small)$/);
    expect(value.style.overflowWrap).toBe('anywhere');
    expect(screen.getByRole('region').style.maxWidth).toBe('100%');
  });
});

describe('nothing is told by colour or a tooltip only', () => {
  it('KpiTile shows the word of its status, not its colour alone', () => {
    render(<KpiTile label="Spend" value={1} status="amber" />);
    const word = screen.getByText('Status: Amber');
    expect(word).toBeVisible();
    expect(word.getAttribute('data-color')).not.toBe('secondary');
    expect(screen.getByRole('region', { name: 'Spend' })).toHaveAccessibleDescription('Status: Amber');
  });

  it('KpiTile says its status', () => {
    render(
      <>
        <KpiTile label="Spend" value={1} status="red" />
        <KpiTile label="Seats" value={1} />
      </>,
    );
    expect(screen.getByRole('region', { name: 'Spend' })).toHaveAccessibleDescription('Status: Red');
    expect(screen.getByRole('region', { name: 'Seats' })).not.toHaveAccessibleDescription();
  });

  it('ShadowModeBadge gives its explanation to a screen reader, and shows it on a tap or a key press', () => {
    render(<ShadowModeBadge shadowMode />);
    const button = screen.getByRole('button', { name: 'Shadow mode' });
    expect(button).toHaveAccessibleDescription('Changes are recorded and audited but not applied.');
    const explanation = screen.getByText('Changes are recorded and audited but not applied.');
    expect(explanation).not.toBeVisible();
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(explanation).toBeVisible();
    fireEvent.click(button);
    expect(explanation).not.toBeVisible();
  });
});

describe('CsvExportButton error', () => {
  it('is written on the background its colour is measured on, whatever surface holds the button', async () => {
    const fetchApi = { fetch: jest.fn(async () => ({ ok: false, status: 500 }) as Response) };
    render(
      <TestApiProvider apis={[[fetchApiRef, fetchApi]]}>
        <CsvExportButton url="/api/x.csv" filename="x.csv" />
      </TestApiProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    const alert = await screen.findByRole('alert');
    // The pair `theme.contrast.test.ts` measures on both themes.
    expect(alert.style.color).toBe('var(--bui-negative-fg-subdued, currentColor)');
    expect(alert.style.backgroundColor).toBe('var(--bui-negative-bg-subdued, transparent)');
  });
});

describe('RequiredSelect', () => {
  const options = [{ value: 'a', label: 'Option A' }];
  async function choose(name: RegExp) {
    fireEvent.click(screen.getByRole('button', { name: /Team/ }));
    fireEvent.click(within(await screen.findByRole('listbox')).getByRole('option', { name }));
  }
  function form(extra: Partial<Parameters<typeof RequiredSelect>[0]> = {}) {
    const onSubmit = jest.fn(e => e.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <RequiredSelect label="Team" name="team" options={options} {...(extra as object)} />
        <button type="submit">Send</button>
      </form>,
    );
    return { onSubmit, send: () => fireEvent.click(screen.getByRole('button', { name: 'Send' })) };
  }

  it.each([[{}], [{ description: 'Who pays.' }], [{ isDisabled: true }]])(
    'tells a screen reader it is required before any submit (%o)',
    extra => {
      form(extra as never);
      expect(screen.getByRole('button', { name: /Team/ })).toHaveAccessibleDescription(/\bRequired\b/);
    },
  );

  it('keeps "required" and the description of the caller beside the message of a refused submit', async () => {
    const { send } = form({ description: 'Who pays.' } as never);
    send();
    const trigger = screen.getByRole('button', { name: /Team/ });
    for (const part of [/Required/, /Who pays\./, /Choose an option\./]) expect(trigger).toHaveAccessibleDescription(part);
  });

  it('says it is required and blocks the form while nothing is chosen, with a message', async () => {
    const { onSubmit, send } = form();
    expect(screen.getAllByText(/Required/).length).toBeGreaterThan(0);
    send();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(await screen.findByText('Choose an option.')).toBeInTheDocument();
  });

  it('lets the form go once an option is chosen', async () => {
    const { onSubmit, send } = form();
    await choose(/Option A/);
    send();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('takes its own message', async () => {
    const { onSubmit, send } = form({ requiredMessage: 'Name your team.' });
    send();
    expect(await screen.findByText('Name your team.')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('refuses what the caller refuses', async () => {
    const { onSubmit, send } = form({ validate: () => 'Not this one.' } as never);
    await choose(/Option A/);
    send();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(await screen.findByText('Not this one.')).toBeInTheDocument();
  });

  it('focuses the select that stops the form, and drops the message once something is chosen', async () => {
    const { send } = form();
    send();
    expect(screen.getByRole('button', { name: /Team/ })).toHaveFocus();
    await choose(/Option A/);
    expect(screen.queryByText('Choose an option.')).not.toBeInTheDocument();
  });

  it('follows the value of the caller, and blocks nothing when disabled or under aria validation', () => {
    for (const [extra, calls] of [
      [{ value: 'a' }, 1],
      [{ value: null }, 0],
      [{ defaultValue: 'a' }, 1],
      [{ isDisabled: true }, 1],
      [{ validationBehavior: 'aria' }, 1],
    ] as const) {
      const { onSubmit, send } = form(extra as never);
      send();
      expect([extra, onSubmit.mock.calls.length]).toEqual([extra, calls]);
      cleanup();
    }
  });

  it('asks again after the form is reset', async () => {
    const { onSubmit, send } = form();
    await choose(/Option A/);
    act(() => document.querySelector('form')!.reset());
    send();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('counts an empty multiple choice as missing', () => {
    const { onSubmit, send } = form({ selectionMode: 'multiple' } as never);
    send();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe('the frontend template', () => {
  it('loads the style sheet of the library the kit is drawn with', () => {
    const template = readFileSync(join(__dirname, '../../../../templates/frontend-wiring.tsx'), 'utf8');
    expect(template).toMatch(/^import '@backstage\/ui\/css\/styles\.css';$/m);
    expect(() => require.resolve('@backstage/ui/css/styles.css')).not.toThrow();
  });
});
