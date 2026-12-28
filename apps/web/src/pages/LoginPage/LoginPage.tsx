import { useState, type FormEvent } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router';
import { useAuth } from '../../auth/AuthProvider.tsx';
import { loginRequest, fetchMfaVerified } from '../../auth/api.ts';
import { afterAuthPath, lockMessage, safeNextPath } from '../../auth/paths.ts';
import { Alert } from '../../components/Alert/Alert.tsx';
import { Button } from '../../components/Button/Button.tsx';
import { OfflineBanner } from '../../components/OfflineBanner/OfflineBanner.tsx';
import { PageFrame } from '../../components/PageFrame/PageFrame.tsx';
import { Skeleton } from '../../components/Skeleton/Skeleton.tsx';
import { TextField } from '../../components/TextField/TextField.tsx';
import { ApiError } from '../../lib/api.ts';
import './LoginPage.css';

/**
 * WHY: there is no registration link. Accounts are created by an admin, and a
 * "Did you mean to register?" line would tell a stranger whether the email exists.
 */
export function LoginPage() {
  const { user, mfaVerified, loading, sessionEnded, setSession, clearSessionEnded } = useAuth();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const next = safeNextPath(params.get('next'));
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [lock, setLock] = useState<string | undefined>();
  const [pending, setPending] = useState(false);

  if (loading) {
    return (
      <PageFrame title="Sign in" className="login-page">
        <Skeleton label="Checking sign in" />
      </PageFrame>
    );
  }

  if (user) {
    return <Navigate to={afterAuthPath(user, mfaVerified, next)} replace />;
  }

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setPending(true);
    setError(undefined);
    setLock(undefined);
    clearSessionEnded();
    loginRequest(email, password)
      .then(async (profile) => {
        const verified = await fetchMfaVerified(profile);
        setSession(profile, verified);
        void navigate(afterAuthPath(profile, verified, next), { replace: true });
      })
      .catch((caught: unknown) => {
        if (caught instanceof ApiError && caught.status === 429) {
          setLock(lockMessage(caught.retryAfterSeconds));
          return;
        }
        const message =
          caught instanceof ApiError
            ? caught.message
            : 'Email or password is incorrect. Check both and try again.';
        setError(message);
      })
      .finally(() => {
        setPending(false);
      });
  };

  return (
    <PageFrame title="Sign in" className="login-page">
      <OfflineBanner />
      {sessionEnded ? <Alert tone="info">Your session ended. Sign in again.</Alert> : null}
      {lock ? <Alert tone="error">{lock}</Alert> : null}
      {error ? <Alert tone="error">{error}</Alert> : null}
      <form className="login-form" onSubmit={onSubmit}>
        <TextField
          id="email"
          label="Email"
          type="email"
          autoComplete="username"
          value={email}
          onChange={(event) => {
            setEmail(event.target.value);
          }}
        />
        <TextField
          id="password"
          label="Password"
          type={showPassword ? 'text' : 'password'}
          autoComplete="current-password"
          value={password}
          onChange={(event) => {
            setPassword(event.target.value);
          }}
        />
        <Button
          type="button"
          variant="secondary"
          onClick={() => {
            setShowPassword((current) => !current);
          }}
        >
          {showPassword ? 'Hide password' : 'Show password'}
        </Button>
        <Button type="submit" variant="primary" loading={pending}>
          {pending ? 'Signing in' : 'Sign in'}
        </Button>
      </form>
    </PageFrame>
  );
}
