import { PageFrame } from '../../components/PageFrame/PageFrame.tsx';
import './AdminAuditPage.css';

export function AdminAuditPage() {
  return <PageFrame className="admin-audit-page" title="Audit log" empty="No audit events yet." />;
}
