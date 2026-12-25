import { FormEvent, useEffect, useId, useRef, useState } from 'react';
import { Select, Text, type SelectProps } from '@backstage/ui';
import { statusTones } from '../tones';

const missing = (value: unknown) => value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0);

/** Out of sight and out of the accessibility tree, but not `display: none`: the browser must still validate it. */
const unseen = { position: 'absolute', width: 1, height: 1, opacity: 0, pointerEvents: 'none', margin: -1 } as const;

/**
 * A `@backstage/ui` `Select` that its `<form>` cannot be sent without: the submit is stopped, the message is shown under
 * the field and the first field at fault takes the focus. In `@backstage/ui` 0.20, `isRequired` of `Select` only prints
 * "(Required)", and `validate` is not run while nothing is chosen. Without a `<form>` (a button that calls the API), the
 * caller still checks the value itself. A `validate` of the caller keeps applying to what is chosen;
 * `validationBehavior="aria"` blocks nothing, as for the other fields of the library.
 */
export function RequiredSelect<M extends 'single' | 'multiple' = 'single'>(
  props: SelectProps<M> & { requiredMessage?: string },
) {
  const { requiredMessage = 'Choose an option.', ...rest } = props;
  const select = rest as SelectProps<M>;
  const controlled: unknown = select.value !== undefined ? select.value : select.selectedKey;
  const initial: unknown = select.defaultValue ?? select.defaultSelectedKey ?? null;
  const [own, setOwn] = useState<unknown>(initial);
  const [asked, setAsked] = useState(false);
  const empty = missing(controlled !== undefined ? controlled : own);
  const error = asked && empty;
  const messageId = useId();
  const requiredId = useId();
  const root = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);

  // A reset of the form puts an uncontrolled select back to its default.
  const first = useRef(initial);
  useEffect(() => {
    const form = field.current?.form;
    const reset = () => {
      setOwn(first.current);
      setAsked(false);
    };
    form?.addEventListener('reset', reset);
    return () => form?.removeEventListener('reset', reset);
  }, []);

  const onInvalid = (event: FormEvent<HTMLInputElement>) => {
    // The browser's own bubble would point at a field nobody sees.
    event.preventDefault();
    setAsked(true);
    const atFault = Array.from(event.currentTarget.form?.elements ?? []).find(e => (e as HTMLInputElement).validity?.valid === false);
    if (atFault === event.currentTarget) root.current?.querySelector('button')?.focus();
  };

  return (
    <div ref={root} style={{ position: 'relative' }}>
      <Select
        {...select}
        isRequired
        isInvalid={error || select.isInvalid}
        // The "(Required)" the library prints is hidden from screen readers.
        aria-describedby={[select['aria-describedby'], requiredId, error ? messageId : undefined].filter(Boolean).join(' ')}
        onChange={(value: any) => {
          setOwn(value);
          select.onChange?.(value);
        }}
      />
      {/* `hidden`: read through the description of the button only, not a second time on its own. */}
      <span id={requiredId} hidden>
        Required
      </span>
      {select.validationBehavior !== 'aria' && (
        <input
          ref={field}
          type="text"
          aria-hidden
          tabIndex={-1}
          autoComplete="off"
          required
          disabled={select.isDisabled}
          form={select.form}
          value={empty ? '' : 'chosen'}
          onChange={() => {}}
          onInvalid={onInvalid}
          style={unseen}
        />
      )}
      {error && (
        <Text
          as="div"
          id={messageId}
          role="alert"
          variant="body-small"
          style={{
            color: `var(${statusTones.red.fg}, currentColor)`,
            backgroundColor: `var(${statusTones.red.bg}, transparent)`,
            padding: '2px 8px',
            width: 'fit-content',
            maxWidth: '100%',
          }}
        >
          {requiredMessage}
        </Text>
      )}
    </div>
  );
}
