import type { AuthProfile } from '@fsms/shared';

export type AuthUser = AuthProfile;

export type AuthState = {
  user: AuthUser | null;
  mfaVerified: boolean;
  loading: boolean;
  sessionEnded: boolean;
};
