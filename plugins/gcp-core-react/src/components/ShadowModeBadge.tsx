import { Badge } from '@backstage/ui';
import { cssVar } from '../theme';
import { statusTones } from '../tones';

/** Tells the user that writes are simulated (shadow mode, SUITE §5); renders nothing when shadow mode is off. */
export function ShadowModeBadge(props: { shadowMode: boolean }) {
  if (!props.shadowMode) return null;
  return (
    <Badge
      title="Shadow mode: changes are recorded and audited but not applied"
      style={{
        color: cssVar('accent', `var(${statusTones.amber.fg}, currentColor)`),
        backgroundColor: `var(${statusTones.amber.bg}, transparent)`,
        border: '1px dashed currentColor',
        fontSize: 'var(--bui-font-size-2, 12px)',
        whiteSpace: 'nowrap',
      }}
    >
      Shadow mode
    </Badge>
  );
}
