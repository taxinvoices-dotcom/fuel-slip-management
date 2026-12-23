import { useEffect } from 'react';
import './Select.css';

export type SelectOption = {
  value: string;
  label: string;
};

type SelectProps = {
  id: string;
  label: string;
  value: string;
  options: SelectOption[];
  storageKey?: string;
  emptyLabel?: string;
  onChange: (value: string) => void;
};

const LAST_VEHICLE_KEY = 'fsms.lastVehicleId';

/**
 * WHY: the last vehicle is a convenience for the next fill-up. It is an id, not a
 * permission. The server still checks that the driver may use that vehicle.
 */
export function rememberVehicle(id: string, storageKey = LAST_VEHICLE_KEY): void {
  localStorage.setItem(storageKey, id);
}

export function readRememberedVehicle(storageKey = LAST_VEHICLE_KEY): string | null {
  return localStorage.getItem(storageKey);
}

/**
 * WHY: a native select stays usable with a keyboard and a screen reader. When the
 * caller has not chosen a value yet, the last stored vehicle is selected if it is
 * still in the list.
 */
export function Select({
  id,
  label,
  value,
  options,
  storageKey = LAST_VEHICLE_KEY,
  emptyLabel = 'Choose a vehicle',
  onChange,
}: SelectProps) {
  useEffect(() => {
    if (value !== '') {
      return;
    }
    const remembered = readRememberedVehicle(storageKey);
    if (remembered && options.some((option) => option.value === remembered)) {
      onChange(remembered);
    }
  }, [onChange, options, storageKey, value]);

  return (
    <div className="select">
      <label className="select__label" htmlFor={id}>
        {label}
      </label>
      <select
        id={id}
        className="select__control"
        value={value}
        onChange={(event) => {
          const next = event.target.value;
          if (next !== '') {
            rememberVehicle(next, storageKey);
          }
          onChange(next);
        }}
      >
        <option value="">{emptyLabel}</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}
