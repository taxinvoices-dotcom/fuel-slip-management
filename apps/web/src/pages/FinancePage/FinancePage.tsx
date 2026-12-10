import { PageFrame } from '../../components/PageFrame/PageFrame.tsx';
import './FinancePage.css';

export function FinancePage() {
  return (
    <PageFrame
      className="finance-page"
      title="Finance"
      empty="Day, week and month totals will appear here."
    />
  );
}
