import { ReactNode } from 'react';
import { Cell, Column, Row, TableBody, TableHeader, TableRoot, Text } from '@backstage/ui';
import type { AuditEntry } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { BreakableText } from './BreakableText';
import { EmptyState } from './EmptyState';
import { uniqueKeys } from './keys';

const readable = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long' });

/**
 * The reader's local date and time with its zone, and the exact UTC time under it: text of the cell, not a tooltip, so
 * that touch, keyboard and screen readers reach it.
 */
function when(occurredAt: AuditEntry['occurredAt']) {
  if (!occurredAt) return '';
  const date = new Date(occurredAt);
  if (Number.isNaN(date.getTime())) return String(occurredAt);
  const utc = date.toISOString();
  return (
    <time dateTime={utc}>
      {readable.format(date)}
      <br />
      {utc.replace('T', ' ').replace(/(\.000)?Z$/, ' UTC')}
    </time>
  );
}

const COLUMNS: { name: string; value: (e: AuditEntry) => ReactNode }[] = [
  { name: 'When', value: e => when(e.occurredAt) },
  { name: 'Actor', value: e => <BreakableText text={e.actor} /> },
  { name: 'Action', value: e => <BreakableText text={e.action} /> },
  { name: 'Target', value: e => <BreakableText text={e.target} /> },
  { name: 'Reason', value: e => e.reason ?? '' },
  { name: 'Ticket', value: e => e.ticketRef ?? '' },
  { name: 'Mode', value: e => (e.dryRun ? 'shadow' : 'applied') },
];

/** The id of the entry; without one, what the row shows. */
const entryKey = (e: AuditEntry) =>
  e.id === undefined || e.id === null
    ? `entry-${JSON.stringify([e.occurredAt, e.actor, e.action, e.target, e.reason, e.ticketRef, e.dryRun])}`
    : `id-${e.id}`;

/** Read-only view of audit rows (SUITE §5 "Audit"); paging is the caller's (server-side). */
export function AuditLogTable(props: { entries: AuditEntry[]; emptyTitle?: string }) {
  if (props.entries.length === 0) return <EmptyState title={props.emptyTitle ?? 'No audit entries'} />;
  const keys = uniqueKeys(props.entries, entryKey);
  return (
    <div style={{ overflowX: 'auto' }}>
      <TableRoot aria-label="Audit log" style={{ minWidth: 960 }}>
        <TableHeader>
          {COLUMNS.map(c => (
            <Column key={c.name} id={c.name} isRowHeader={c.name === 'When'}>
              {c.name}
            </Column>
          ))}
        </TableHeader>
        <TableBody>
          {props.entries.map((e, i) => (
            // The React key and the id of the row are one: a row that React keeps keeps its id.
            <Row key={keys[i]} id={keys[i]}>
              {COLUMNS.map(c => (
                <Cell key={c.name}>
                  <Text as="div" variant="body-small" style={{ overflowWrap: 'anywhere' }}>
                    {c.value(e)}
                  </Text>
                </Cell>
              ))}
            </Row>
          ))}
        </TableBody>
      </TableRoot>
    </div>
  );
}
