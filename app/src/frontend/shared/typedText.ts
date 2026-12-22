/**
 * A text box that keeps what is typed itself (on site, T-701: a sentence typed fast kept only its
 * last character). UI Kit draws across a bridge, so a `value` written back into a box can arrive
 * after newer key presses and wipe them. The box gets `defaultValue` and reports each change; to
 * clear it or put new text in, `replace` draws it afresh under a new `key`.
 *
 *   const name = useTypedText();
 *   <Textfield key={name.key} defaultValue={name.text} onChange={name.onChange} />
 */
import { useCallback, useState } from 'react';

export interface TypedText {
  /** What the box holds now. */
  text: string;
  /** Give the box this key, so `replace` draws it afresh. */
  key: number;
  onChange: (event: { target: { value?: unknown } }) => void;
  /** Puts new text in the box (`''` clears it). */
  replace: (text: string) => void;
}

export function useTypedText(initial = ''): TypedText {
  const [text, setText] = useState(initial);
  const [key, setKey] = useState(0);
  const onChange = useCallback((event: { target: { value?: unknown } }) => {
    setText(typeof event.target.value === 'string' ? event.target.value : '');
  }, []);
  const replace = useCallback((next: string) => {
    setText(next);
    setKey((current) => current + 1);
  }, []);
  return { text, key, onChange, replace };
}
