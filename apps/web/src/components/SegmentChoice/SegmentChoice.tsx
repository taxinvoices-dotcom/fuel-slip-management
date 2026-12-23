import { useRef, type KeyboardEvent } from 'react';
import './SegmentChoice.css';

export type SegmentOption = {
  value: string;
  label: string;
};

type SegmentChoiceProps = {
  label: string;
  name: string;
  value: string;
  options: SegmentOption[];
  onChange: (value: string) => void;
};

/**
 * WHY: petrol and diesel are a radiogroup of large buttons, not a dropdown. One tap
 * is enough at the pump. The selected option also changes weight and an underline,
 * so the choice is not carried by colour alone. Arrow keys move the selection, which
 * is the keyboard pattern for a radio group.
 */
export function SegmentChoice({ label, name, value, options, onChange }: SegmentChoiceProps) {
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);

  function move(current: number, delta: number) {
    const nextIndex = (current + delta + options.length) % options.length;
    const next = options[nextIndex];
    if (next) {
      onChange(next.value);
      buttons.current[nextIndex]?.focus();
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      move(index, 1);
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      move(index, -1);
    }
  }

  return (
    <div className="segment-choice">
      <p className="segment-choice__label" id={`${name}-label`}>
        {label}
      </p>
      <div className="segment-choice__group" role="radiogroup" aria-labelledby={`${name}-label`}>
        {options.map((option, index) => {
          const selected = option.value === value;
          return (
            <button
              key={option.value}
              ref={(node) => {
                buttons.current[index] = node;
              }}
              type="button"
              role="radio"
              aria-checked={selected}
              className={
                selected
                  ? 'segment-choice__option segment-choice__option--selected'
                  : 'segment-choice__option'
              }
              tabIndex={selected || (value === '' && index === 0) ? 0 : -1}
              onClick={() => {
                onChange(option.value);
              }}
              onKeyDown={(event) => {
                onKeyDown(event, index);
              }}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
