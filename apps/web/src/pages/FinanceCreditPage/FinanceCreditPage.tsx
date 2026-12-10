import { PageFrame } from '../../components/PageFrame/PageFrame.tsx';
import './FinanceCreditPage.css';

export function FinanceCreditPage() {
  return (
    <PageFrame
      className="finance-credit-page"
      title="Engen credit"
      empty="No credit balance yet."
    />
  );
}
