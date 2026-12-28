import { useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { challengeMfa } from '../../auth/api.ts';
import { useAuth } from '../../auth/AuthProvider.tsx';
import { afterAuthPath, safeNextPath } from '../../auth/paths.ts';
import { Alert } from '../../components/Alert/Alert.tsx';
import { Button } from '../../components/Button/Button.tsx';
import { OfflineBanner } from '../../components/OfflineBanner/OfflineBanner.tsx';
import { PageFrame } from '../../components/PageFrame/PageFrame.tsx';
import { TextField } from '../../components/TextField/TextField.tsx';
import { ApiError } from '../../lib/api.ts';
import './MfaChallengePage.css';

export function MfaChallengePage() {
  const { user, markMfaVerified } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [code, setCode] = useState('');
  const [backupCode, setBackupCode] = useState('');
  const [useBackup, setUseBackup] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [pending, setPending] = useState(false);

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setPending(true);
    setError(undefined);
    challengeMfa(useBackup ? { backupCode } : { code })
      .then(() => {
        markMfaVerified();
        if (user) {
          void navigate(
            afterAuthPath({ ...user, mfaEnrolled: true }, true, safeNextPath(params.get('next'))),
            {
              replace: true,
            },
          );
        }
      })
      .catch((caught: unknown) => {
        setError(
          caught instanceof ApiError
            ? caught.message
            : 'Code is incorrect. Check the code and try again.',
        );
      })
      .finally(() => {
        setPending(false);
      });
  };

  return (
    <PageFrame title="Enter authenticator code" className="mfa-challenge-page">
      <OfflineBanner />
      {error ? <Alert tone="error">{error}</Alert> : null}
      <form className="mfa-challenge-form" onSubmit={onSubmit}>
        {useBackup ? (
          <TextField
            id="backup-code"
            label="Backup code"
            autoComplete="one-time-code"
            value={backupCode}
            onChange={(event) => {
              setBackupCode(event.target.value);
            }}
          />
        ) : (
          <TextField
            id="mfa-code"
            label="6-digit code"
            inputMode="numeric"
            autoComplete="one-time-code"
            value={code}
            onChange={(event) => {
              setCode(event.target.value);
            }}
          />
        )}
        <Button type="submit" variant="primary" loading={pending}>
          Continue
        </Button>
        <Button
          type="button"
          variant="secondary"
          onClick={() => {
            setUseBackup((current) => !current);
            setError(undefined);
          }}
        >
          {useBackup ? 'Use an authenticator code' : 'Use a backup code'}
        </Button>
      </form>
    </PageFrame>
  );
}
