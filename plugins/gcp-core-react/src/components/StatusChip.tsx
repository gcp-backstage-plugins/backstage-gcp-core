import { Badge } from '@backstage/ui';
import { cssVar, RagStatus } from '../theme';
import { statusTones } from '../tones';

const LABELS: Record<RagStatus, string> = {
  red: 'Red',
  amber: 'Amber',
  green: 'Green',
  grey: 'Unknown',
};

/** A label longer than this would push a phone page sideways on one line. */
const LONG_LABEL = 32;

/**
 * RAG status chip; the text label is always shown (colour is never the only signal). `wrap` lets the label take several
 * lines, long words included: by default only a label of more than 32 characters does, so that a short one is never
 * broken in a narrow column.
 */
export function StatusChip(props: { status: RagStatus; label?: string; wrap?: boolean }) {
  const tone = statusTones[props.status];
  const label = props.label ?? LABELS[props.status];
  const wrap = props.wrap ?? label.length > LONG_LABEL;
  return (
    <Badge
      role="status"
      data-status={props.status}
      icon={
        <span
          aria-hidden
          style={{
            width: 8,
            height: 8,
            borderRadius: 4,
            flexShrink: 0,
            background: 'currentColor',
          }}
        />
      }
      style={{
        color: cssVar(`rag-${props.status}`, `var(${tone.fg}, currentColor)`),
        backgroundColor: `var(${tone.bg}, transparent)`,
        border: '1px solid currentColor',
        borderRadius: 'var(--bui-radius-full, 999px)',
        fontSize: 'var(--bui-font-size-2, 12px)',
        ...(wrap
          ? {
              whiteSpace: 'normal',
              overflowWrap: 'anywhere',
              maxWidth: '100%',
              // The badge of the library has a fixed height: a second line would leave it.
              height: 'auto',
              minHeight: 26,
              paddingBlock: 2,
            }
          : { whiteSpace: 'nowrap' }),
      }}
    >
      {label}
    </Badge>
  );
}
