import { Badge } from '@backstage/ui';
import { cssVar, RagStatus } from '../theme';
import { statusTones } from '../tones';

const LABELS: Record<RagStatus, string> = {
  red: 'Red',
  amber: 'Amber',
  green: 'Green',
  grey: 'Unknown',
};

/** RAG status chip; the text label is always shown (colour is never the only signal). */
export function StatusChip(props: { status: RagStatus; label?: string }) {
  const tone = statusTones[props.status];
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
        whiteSpace: 'nowrap',
      }}
    >
      {props.label ?? LABELS[props.status]}
    </Badge>
  );
}
