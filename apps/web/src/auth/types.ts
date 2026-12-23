import type { UserRole } from '@fsms/shared';

export type AuthUser = {
  id: string;
  name: string;
  role: UserRole;
  mustChangePassword: boolean;
  mfaRequired: boolean;
  mfaEnrolled: boolean;
};

export type AuthState = {
  user: AuthUser | null;
  mfaVerified: boolean;
  loading: boolean;
  sessionEnded: boolean;
};
