import type { InputHTMLAttributes, ReactNode } from 'react';
import './TextField.css';

type TextFieldProps = {
  id: string;
  label: string;
  hint?: string;
  error?: string;
  prefix?: ReactNode;
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'id'>;

/**
 * WHY: the label stays visible above the input. A placeholder disappears as soon as
 * the driver types, and a pump is a bad place to remember what the field was for.
 * The hint and the error are named by aria-describedby, and aria-invalid marks the
 * field itself. Font size stays 16px so iOS does not zoom the page on focus.
 */
export function TextField({ id, label, hint, error, prefix, className, ...rest }: TextFieldProps) {
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined;
  const inputClass = ['text-field__input', className].filter(Boolean).join(' ');

  return (
    <div className="text-field">
      <label className="text-field__label" htmlFor={id}>
        {label}
      </label>
      <div className="text-field__control">
        {prefix ? (
          <span className="text-field__prefix" aria-hidden="true">
            {prefix}
          </span>
        ) : null}
        <input
          {...rest}
          id={id}
          className={inputClass}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
        />
      </div>
      {hint ? (
        <p className="text-field__hint" id={hintId}>
          {hint}
        </p>
      ) : null}
      {error ? (
        <p className="text-field__error" id={errorId}>
          {error}
        </p>
      ) : null}
    </div>
  );
}
