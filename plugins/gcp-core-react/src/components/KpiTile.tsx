import { ReactNode, useId } from 'react';
import { Card, CardBody, Text } from '@backstage/ui';
import { cssVar, gcpSuiteTokens, RagStatus } from '../theme';
import { statusLabels, statusTones } from '../tones';

/** A labelled figure (seats used, spend this month…) with an optional hint and RAG accent. */
export function KpiTile(props: { label: string; value: ReactNode; hint?: ReactNode; status?: RagStatus }) {
  const statusId = useId();
  let accent: string = gcpSuiteTokens.accents['gcp-core'];
  if (props.status) {
    // "Unknown" is muted, not the strong text colour of its chip.
    const token = props.status === 'grey' ? '--bui-fg-secondary' : statusTones[props.status].fg;
    accent = `var(${token}, ${gcpSuiteTokens.rag[props.status]})`;
  }
  return (
    <Card
      role="region"
      aria-label={props.label}
      aria-describedby={props.status ? statusId : undefined}
      // The library card takes the whole row; a tile is as wide as its content, to sit next to others.
      style={{
        borderLeft: `4px solid ${cssVar('kpi-accent', accent)}`,
        width: 'auto',
        minWidth: 160,
        maxWidth: '100%',
      }}
    >
      <CardBody>
        <Text as="div" variant="body-small">
          {props.label}
        </Text>
        <Text as="div" variant={{ initial: 'title-small', sm: 'title-medium' }} style={{ overflowWrap: 'anywhere' }}>
          {props.value}
        </Text>
        {props.status && (
          // In words too: the colour of the accent is not enough.
          <Text as="div" id={statusId} variant="body-x-small">
            Status: {statusLabels[props.status]}
          </Text>
        )}
        {props.hint && (
          <Text as="div" variant="body-x-small">
            {props.hint}
          </Text>
        )}
      </CardBody>
    </Card>
  );
}
