import { Cell, Column, Row, TableBody, TableHeader, TableRoot, Text } from '@backstage/ui';
import type { AuditEntry } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { EmptyState } from './EmptyState';

const COLUMNS: { name: string; value: (e: AuditEntry) => string }[] = [
  {
    name: 'When',
    value: e => (e.occurredAt ? new Date(e.occurredAt).toISOString() : ''),
  },
  { name: 'Actor', value: e => e.actor },
  { name: 'Action', value: e => e.action },
  { name: 'Target', value: e => e.target },
  { name: 'Reason', value: e => e.reason ?? '' },
  { name: 'Ticket', value: e => e.ticketRef ?? '' },
  { name: 'Mode', value: e => (e.dryRun ? 'shadow' : 'applied') },
];

/** In a narrow column an ISO 8601 instant breaks between its date and its time, not in the middle of either. */
const wrapAtTime = (instant: string) => (
  <>
    {instant.slice(0, 10)}
    <wbr />
    {instant.slice(10)}
  </>
);

/** Read-only view of audit rows (SUITE §5 "Audit"); paging is the caller's (server-side). */
export function AuditLogTable(props: { entries: AuditEntry[]; emptyTitle?: string }) {
  if (props.entries.length === 0) return <EmptyState title={props.emptyTitle ?? 'No audit entries'} />;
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
            <Row key={e.id ?? i} id={`row-${i}`}>
              {COLUMNS.map(c => (
                <Cell key={c.name}>
                  <Text as="div" variant="body-small" style={{ overflowWrap: 'anywhere' }}>
                    {c.name === 'When' ? wrapAtTime(c.value(e)) : c.value(e)}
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
