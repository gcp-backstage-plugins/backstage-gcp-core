import { useState } from 'react';
import { Button, Flex, Text } from '@backstage/ui';
import { fetchApiRef, useApi } from '@backstage/core-plugin-api';
import { statusTones } from '../tones';

/**
 * Downloads a server-side CSV export (all matching rows, SUITE §5 "CSV"). The backend builds the file with
 * `toCsvStream()`; this button only fetches `url` with the user's credentials and saves the response.
 */
export function CsvExportButton(props: { url: string; filename: string; label?: string }) {
  const fetchApi = useApi(fetchApiRef);
  const [state, setState] = useState<'idle' | 'busy' | 'error'>('idle');
  const onPress = async () => {
    setState('busy');
    try {
      const res = await fetchApi.fetch(props.url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const href = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = href;
      a.download = props.filename;
      a.click();
      URL.revokeObjectURL(href);
      setState('idle');
    } catch {
      setState('error');
    }
  };
  return (
    <Flex align="center" gap="2" style={{ display: 'inline-flex', flexWrap: 'wrap' }}>
      <Button variant="secondary" onPress={onPress} isPending={state === 'busy'}>
        {state === 'busy' ? 'Exporting…' : props.label ?? 'Export CSV'}
      </Button>
      {state === 'error' && (
        // On its own background: the pair is made to be read together, whatever surface holds the button.
        <Text
          role="alert"
          variant="body-medium"
          style={{
            color: `var(${statusTones.red.fg}, currentColor)`,
            backgroundColor: `var(${statusTones.red.bg}, transparent)`,
            borderRadius: 'var(--bui-radius-2, 4px)',
            padding: '2px 8px',
          }}
        >
          Export failed, try again.
        </Text>
      )}
    </Flex>
  );
}
