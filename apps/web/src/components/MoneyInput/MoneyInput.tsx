import { useState } from 'react';
import { TextField } from '../TextField/TextField.tsx';
import { formatMoneyTyping, moneyInputError, readMoneyTyping } from './money-input.ts';
import './MoneyInput.css';

type MoneyInputProps = {
  id: string;
  label: string;
  value: string;
  hint?: string;
  error?: string;
  autoFocus?: boolean;
  onChange: (clean: string) => void;
};

/**
 * WHY: inputMode decimal opens the number keypad. type=number is avoided because it
 * accepts exponent text and hands the value over as a float. The field emits a clean
 * string such as 1250.50, and the thousands spaces appear only while the field is blurred.
 */
export function MoneyInput({
  id,
  label,
  value,
  hint,
  error,
  autoFocus,
  onChange,
}: MoneyInputProps) {
  const [focused, setFocused] = useState(false);
  const [typingError, setTypingError] = useState<string | undefined>();
  const shownError = error ?? typingError ?? moneyInputError(value);
  const display = focused ? value : formatMoneyTyping(value);

  return (
    <TextField
      id={id}
      label={label}
      hint={hint}
      error={shownError}
      prefix="R"
      className="money-input"
      inputMode="decimal"
      autoComplete="off"
      autoFocus={autoFocus}
      value={display}
      onFocus={() => {
        setFocused(true);
      }}
      onBlur={() => {
        setFocused(false);
      }}
      onChange={(event) => {
        const next = readMoneyTyping(event.target.value);
        if (next.error) {
          setTypingError(next.error);
          return;
        }
        setTypingError(undefined);
        onChange(next.clean);
      }}
    />
  );
}
