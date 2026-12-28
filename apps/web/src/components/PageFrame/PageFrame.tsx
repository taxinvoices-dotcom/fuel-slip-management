import type { ReactNode } from 'react';
import { ScreenStatus } from '../ScreenStatus/ScreenStatus.tsx';
import './PageFrame.css';

type PageFrameProps = {
  title: string;
  empty?: string;
  error?: string;
  className?: string;
  children?: ReactNode;
};

export function PageFrame({ title, empty, error, className, children }: PageFrameProps) {
  const sectionClass = className ? `page-frame ${className}` : 'page-frame';
  return (
    <section className={sectionClass}>
      <h1 tabIndex={-1}>{title}</h1>
      {children}
      <ScreenStatus empty={empty} error={error} />
    </section>
  );
}
