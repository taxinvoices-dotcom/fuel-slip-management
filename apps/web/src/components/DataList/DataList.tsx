import type { ReactNode } from 'react';
import './DataList.css';

export type DataColumn = {
  key: string;
  header: string;
};

export type DataRow = {
  id: string;
  cells: Record<string, ReactNode>;
};

type DataListProps = {
  caption: string;
  columns: DataColumn[];
  rows: DataRow[];
};

/**
 * WHY: one table serves both layouts. Under 700px CSS turns each row into a card,
 * and the column header stays in the cell for a screen reader. A second card list
 * would drift from the table and hide a column on one of the two layouts.
 */
export function DataList({ caption, columns, rows }: DataListProps) {
  return (
    <table className="data-list">
      <caption>{caption}</caption>
      <thead>
        <tr>
          {columns.map((column) => (
            <th key={column.key} scope="col">
              {column.header}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.id}>
            {columns.map((column) => (
              <td key={column.key} data-label={column.header}>
                {row.cells[column.key]}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
