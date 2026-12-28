import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { startMfaSetup, verifyMfaSetup } from '../../auth/api.ts';
import { useAuth } from '../../auth/AuthProvider.tsx';
import { homeForRole } from '../../auth/paths.ts';
import { Alert } from '../../components/Alert/Alert.tsx';
import { Button } from '../../components/Button/Button.tsx';
import { OfflineBanner } from '../../components/OfflineBanner/OfflineBanner.tsx';
import { PageFrame } from '../../components/PageFrame/PageFrame.tsx';
import { Skeleton } from '../../components/Skeleton/Skeleton.tsx';
import { TextField } from '../../components/TextField/TextField.tsx';
import { ApiError } from '../../lib/api.ts';
import './MfaSetupPage.css';

export function MfaSetupPage() {
  const { user, markMfaVerified, refresh } = useAuth();
  const navigate = useNavigate();
  const [qrCode, setQrCode] = useState<string | undefined>();
  const [secret, setSecret] = useState<string | undefined>();
  const [code, setCode] = useState('');
  const [backupCodes, setBackupCodes] = useState<string[] | undefined>();
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [pending, setPending] = useState(false);

  useEffect(() => {
    startMfaSetup()
      .then((setup) => {
        setQrCode(setup.qrCode);
        setSecret(setup.secret);
      })
      .catch((caught: unknown) => {
        setError(
          caught instanceof ApiError
            ? caught.message
            : 'Setup could not start. Refresh the page and try again.',
        );
      });
  }, []);

  const onVerify = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setPending(true);
    setError(undefined);
    verifyMfaSetup(code)
      .then((codes) => {
        setBackupCodes(codes);
        markMfaVerified();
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

  if (backupCodes) {
    return (
      <PageFrame title="Save your backup codes" className="mfa-setup-page">
        <OfflineBanner />
        {/* WHY: the server stored only hashes. These ten codes are shown once, and
            Continue stays blocked until the person confirms they saved them. */}
        <p>Store these codes somewhere safe. They will not be shown again.</p>
        <ul className="mfa-setup-page__codes">
          {backupCodes.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
        <label className="mfa-setup-page__saved">
          <input
            type="checkbox"
            checked={saved}
            onChange={(event) => {
              setSaved(event.target.checked);
            }}
          />
          I have saved these
        </label>
        <Button
          type="button"
          variant="primary"
          disabled={!saved}
          onClick={() => {
            void refresh().then(() => {
              if (user) {
                void navigate(homeForRole(user.role), { replace: true });
              }
            });
          }}
        >
          Continue
        </Button>
      </PageFrame>
    );
  }

  if (!qrCode || !secret) {
    return error ? (
      <PageFrame title="Set up authenticator" error={error} />
    ) : (
      <PageFrame title="Set up authenticator" className="mfa-setup-page">
        <OfflineBanner />
        <Skeleton label="Preparing authenticator setup" />
      </PageFrame>
    );
  }

  return (
    <PageFrame title="Set up authenticator" className="mfa-setup-page">
      <OfflineBanner />
      <p>Scan this code with an authenticator app, or type the secret if the phone cannot scan.</p>
      {error ? <Alert tone="error">{error}</Alert> : null}
      <img className="mfa-setup-page__qr" src={qrCode} alt="Authenticator QR code" />
      <p className="mfa-setup-page__secret">{secret}</p>
      <form className="mfa-setup-form" onSubmit={onVerify}>
        <TextField
          id="mfa-setup-code"
          label="6-digit code"
          inputMode="numeric"
          autoComplete="one-time-code"
          value={code}
          onChange={(event) => {
            setCode(event.target.value);
          }}
        />
        <Button type="submit" variant="primary" loading={pending}>
          Verify
        </Button>
      </form>
    </PageFrame>
  );
}
