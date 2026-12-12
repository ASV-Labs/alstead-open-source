import { createContext, useContext } from "react";
export function alsteadWebConfig() {
  const raw = import.meta.env.VITE_ALSTEAD_AUTH_URL as string | undefined;
  if (!raw) return null;
  const url = new URL(raw);
  if (
    url.protocol !== "https:" ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    throw new Error("Invalid Alstead auth origin");
  const clientId = import.meta.env.VITE_ALSTEAD_CLIENT_ID as string | undefined;
  return { issuer: url.origin, clientId: clientId ?? "" };
}
type Auth = {
  isLoaded: boolean;
  isSignedIn: boolean;
  userId: string | null;
  getToken: () => Promise<string | null>;
  signIn: () => void;
  signOut: () => Promise<void>;
  account: () => void;
};
export const AlsteadAuthContext = createContext<Auth | null>(null);
export function useAlsteadAuth() {
  const value = useContext(AlsteadAuthContext);
  if (!value) throw new Error("Alstead auth provider missing");
  return value;
}

declare global {
  interface Window {
    alsteadAuthBridge?: {
      getToken: () => Promise<string | null>;
      signIn: () => Promise<string | null>;
      signOut: () => Promise<void>;
      cancel: () => Promise<void>;
    };
  }
}
