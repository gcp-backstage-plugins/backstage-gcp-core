import { ReactNode } from 'react';
import { Flex, Text } from '@backstage/ui';

/** Explains why a list is empty and what to do next. */
export function EmptyState(props: { title: string; description?: ReactNode; action?: ReactNode }) {
  return (
    <Flex role="note" direction="column" align="center" gap="2" p="6" style={{ textAlign: 'center' }}>
      <Text as="h3" variant="title-x-small" weight="bold">
        {props.title}
      </Text>
      {props.description && (
        <Text as="div" variant="body-medium">
          {props.description}
        </Text>
      )}
      {props.action}
    </Flex>
  );
}
