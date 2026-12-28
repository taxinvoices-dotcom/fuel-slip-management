import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { changePasswordRequest, fetchMfaVerified } from '../../auth/api.ts';
import { useAuth } from '../../auth/AuthProvider.tsx';
import { afterAuthPath } from '../../auth/paths.ts';
import { Alert } from '../../components/Alert/Alert.tsx';
import { Button } from '../../components/Button/Button.tsx';
import { OfflineBanner } from '../../components/OfflineBanner/OfflineBanner.tsx';
import { PageFrame } from '../../components/PageFrame/PageFrame.tsx';
import { TextField } from '../../components/TextField/TextField.tsx';
import { ApiError } from '../../lib/api.ts';
import './ChangePasswordPage.css';

export function ChangePasswordPage() {
  const { setSession } = useAuth();
  const navigate = useNavigate();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [pending, setPending] = useState(false);

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (newPassword !== confirm) {
      setError('The new passwords do not match. Type the same password in both boxes.');
      return;
    }
    setPending(true);
    setError(undefined);
    changePasswordRequest(currentPassword, newPassword)
      .then(async (profile) => {
        const verified = await fetchMfaVerified(profile);
        setSession(profile, verified);
        void navigate(afterAuthPath(profile, verified), { replace: true });
      })
      .catch((caught: unknown) => {
        setError(
          caught instanceof ApiError
            ? caught.message
            : 'The password could not be changed. Try again.',
        );
      })
      .finally(() => {
        setPending(false);
      });
  };

  return (
    <PageFrame title="Change password" className="change-password-page">
      <OfflineBanner />
      <p>At least 10 characters. Do not use a common password.</p>
      {error ? <Alert tone="error">{error}</Alert> : null}
      <form className="change-password-form" onSubmit={onSubmit}>
        <TextField
          id="current-password"
          label="Current password"
          type="password"
          autoComplete="current-password"
          value={currentPassword}
          onChange={(event) => {
            setCurrentPassword(event.target.value);
          }}
        />
        <TextField
          id="new-password"
          label="New password"
          type="password"
          autoComplete="new-password"
          value={newPassword}
          onChange={(event) => {
            setNewPassword(event.target.value);
          }}
        />
        <TextField
          id="confirm-password"
          label="Confirm new password"
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(event) => {
            setConfirm(event.target.value);
          }}
        />
        <Button type="submit" variant="primary" loading={pending}>
          Save password
        </Button>
      </form>
    </PageFrame>
  );
}
