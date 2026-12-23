import { useEffect, useState } from 'react';
import { Button } from '../components/Button/Button.tsx';
import { Modal } from '../components/Modal/Modal.tsx';
import { fetchMe } from './api.ts';
import { useAuth } from './AuthProvider.tsx';
import { STAFF_IDLE_WARNING_MS } from './paths.ts';

/**
 * WHY: finance and admin lose the session after thirty idle minutes. The warning
 * opens two minutes before that, and Stay signed in calls GET /api/auth/me so the
 * server refreshes lastSeen. A driver has a longer window and does not see this.
 */
export function IdleWarning() {
  const { user, lastSeenAt, touch, logout } = useAuth();
  const [open, setOpen] = useState(false);
  const staff = user?.role === 'finance' || user?.role === 'admin';

  useEffect(() => {
    if (!staff) {
      setOpen(false);
      return;
    }
    const timer = window.setInterval(() => {
      if (Date.now() - lastSeenAt >= STAFF_IDLE_WARNING_MS) {
        setOpen(true);
      }
    }, 15_000);
    return () => {
      window.clearInterval(timer);
    };
  }, [staff, lastSeenAt]);

  if (!staff) {
    return null;
  }

  return (
    <Modal
      open={open}
      title="Stay signed in?"
      onClose={() => {
        setOpen(false);
      }}
    >
      <p>You will be signed out soon because this screen has been idle.</p>
      <Button
        type="button"
        variant="primary"
        onClick={() => {
          void fetchMe().then(() => {
            touch();
            setOpen(false);
          });
        }}
      >
        Stay signed in
      </Button>
      <Button
        type="button"
        variant="secondary"
        onClick={() => {
          void logout();
        }}
      >
        Sign out
      </Button>
    </Modal>
  );
}
