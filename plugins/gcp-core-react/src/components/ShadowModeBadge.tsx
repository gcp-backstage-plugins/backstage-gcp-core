import { useId, useState } from 'react';
import { Badge } from '@backstage/ui';
import { cssVar } from '../theme';
import { statusTones } from '../tones';

const EXPLANATION = 'Changes are recorded and audited but not applied.';

/**
 * Tells the user that writes are simulated (shadow mode, SUITE §5); renders nothing when shadow mode is off. The badge
 * is a button: a tap or a key press shows what shadow mode means, which a screen reader is told with the name.
 */
export function ShadowModeBadge(props: { shadowMode: boolean }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  if (!props.shadowMode) return null;
  return (
    // Phrasing content only: the badge is used inside headings and paragraphs.
    <span style={{ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        aria-describedby={id}
        onClick={() => setOpen(value => !value)}
        style={{ display: 'inline-flex', padding: 0, border: 0, background: 'none', cursor: 'pointer', borderRadius: 'var(--bui-radius-2, 4px)' }}
      >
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
      </button>
      <span id={id} hidden={!open} style={{ fontSize: 'var(--bui-font-size-2, 12px)', fontWeight: 'normal' }}>
        {EXPLANATION}
      </span>
    </span>
  );
}
