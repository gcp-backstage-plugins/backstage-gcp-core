import { Fragment } from 'react';

/**
 * A long service name or e-mail address that breaks after `.`, `@` or `-` rather than in the middle of a word. A part
 * that is still wider than its place is cut, so that it never pushes a phone page sideways. The text is unchanged: the
 * break places are `<wbr>` elements, so a copy gives the value back.
 */
export function BreakableText(props: { text: string }) {
  const parts = props.text.split(/(?<=[.@-])/);
  return (
    <span style={{ overflowWrap: 'anywhere' }}>
      {parts.map((part, i) => (
        // The list is derived from the text alone and never reordered.
        <Fragment key={i}>
          {i > 0 && <wbr />}
          {part}
        </Fragment>
      ))}
    </span>
  );
}
