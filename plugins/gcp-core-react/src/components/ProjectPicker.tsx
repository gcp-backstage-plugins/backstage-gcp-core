import { useEffect, useState } from 'react';
import { Alert, Select, SelectItem, Text } from '@backstage/ui';
import { useApi } from '@backstage/core-plugin-api';
import type { ProjectAccessLevel, ScopedGcpProject } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { gcpCoreApiRef } from '../api';
import { firstOfEach } from './keys';

/** Key of the "Select a project" option; no Google Cloud project id can hold an underscore. */
const NONE = '_none';

/**
 * Picks one of the signed-in user's GCP projects at `minLevel` or above (data from the gcp-core backend; the
 * backend re-checks access on every write, this list is a convenience, SUITE §5 "Permissions").
 */
export function ProjectPicker(props: {
  value?: string;
  onChange: (project: ScopedGcpProject | undefined) => void;
  minLevel?: ProjectAccessLevel;
  label?: string;
}) {
  const api = useApi(gcpCoreApiRef);
  const [projects, setProjects] = useState<ScopedGcpProject[] | undefined>();
  const [error, setError] = useState<string | undefined>();
  useEffect(() => {
    let live = true;
    api
      .getMyProjects(props.minLevel ?? 'read')
      .then(p => live && setProjects(p))
      .catch(e => live && setError(String(e?.message ?? e)));
    return () => {
      live = false;
    };
  }, [api, props.minLevel]);
  if (error) return <Alert role="alert" status="danger" icon title={`Projects could not be loaded: ${error}`} />;
  if (!projects) {
    return (
      <Text aria-busy="true" variant="body-medium">
        Loading projects…
      </Text>
    );
  }
  if (projects.length === 0) {
    return (
      <Text role="note" variant="body-medium">
        No project available at this access level.
      </Text>
    );
  }
  return (
    <Select
      label={props.label ?? 'GCP project'}
      placeholder="Select a project"
      items={[
        { id: NONE, label: 'Select a project' },
        ...firstOfEach(projects, p => p.projectId).map(p => ({
          id: p.projectId,
          label: `${p.displayName} (${p.projectId})${p.environment ? ` · ${p.environment}` : ''}`,
        })),
      ]}
      value={props.value || null}
      onChange={key => props.onChange(projects.find(p => p.projectId === key))}
      style={{ width: '100%', maxWidth: 480 }}
    >
      {item => (
        // The text wraps: on a narrow screen the end of a long label (project id, environment) stays readable.
        <SelectItem id={item.id} textValue={item.label} showSelectionIndicator>
          <span style={{ overflowWrap: 'anywhere' }}>{item.label}</span>
        </SelectItem>
      )}
    </Select>
  );
}
