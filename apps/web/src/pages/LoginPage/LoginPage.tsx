import type { FormEvent } from 'react';
import { PageFrame } from '../../components/PageFrame/PageFrame.tsx';
import './LoginPage.css';

export function LoginPage() {
  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
  };

  return (
    <PageFrame title="Sign in" className="login-page">
      <form className="login-form" onSubmit={onSubmit}>
        <label className="login-form__field" htmlFor="email">
          Email
          <input id="email" name="email" type="email" autoComplete="username" />
        </label>
        <label className="login-form__field" htmlFor="password">
          Password
          <input id="password" name="password" type="password" autoComplete="current-password" />
        </label>
        <button type="submit">Sign in</button>
      </form>
    </PageFrame>
  );
}
