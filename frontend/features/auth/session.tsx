"use client";

import { createContext, useContext } from "react";

export type AuthOptions = {
  oauth_name: string | null;
  password_reset: boolean;
  setup_available: boolean;
  first_run: boolean;
  email_code?: boolean;
  wechat?: boolean;
  require_verified_email?: boolean;
};
export type Session = {
  user: {
    id: string;
    name: string;
    email: string;
    has_password: boolean;
    oauth_linked: boolean;
    email_verified?: boolean;
    wechat_linked?: boolean;
    is_site_admin?: boolean;
  };
  csrf_token: string;
};
type Auth = {
  session: Session;
  options: AuthOptions;
  refreshSession: () => Promise<Session>;
  logout: () => void;
};
export const AuthContext = createContext<Auth | null>(null);
export function useAuth() {
  const auth = useContext(AuthContext);
  if (!auth) throw new Error("Missing authenticated account");
  return auth;
}
