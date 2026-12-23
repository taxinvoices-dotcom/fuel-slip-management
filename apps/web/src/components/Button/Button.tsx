import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { Spinner } from '../Spinner/Spinner.tsx';
import './Button.css';

type ButtonProps = {
  variant: 'primary' | 'secondary' | 'danger';
  type: 'button' | 'submit' | 'reset';
  loading?: boolean;
  children: ReactNode;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'>;

/**
 * WHY: every action uses this button so the 48px target and the focus ring are not
 * forgotten on one screen. type is required, otherwise a button inside a form submits
 * when the driver only meant to open a panel. Loading keeps the label in the layout
 * so the button does not shrink under the thumb.
 */
export function Button({
  variant,
  type,
  loading = false,
  disabled,
  children,
  className,
  ...rest
}: ButtonProps) {
  const classes = ['button', `button--${variant}`, className].filter(Boolean).join(' ');
  return (
    <button
      {...rest}
      type={type}
      className={classes}
      disabled={disabled === true || loading}
      aria-busy={loading}
    >
      <span className={loading ? 'button__label button__label--loading' : 'button__label'}>
        {children}
      </span>
      {loading ? <Spinner label="Working" /> : null}
    </button>
  );
}
