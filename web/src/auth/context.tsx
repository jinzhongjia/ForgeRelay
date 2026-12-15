import type { Accessor, JSX } from "solid-js";
import { createContext, createSignal, useContext } from "solid-js";

// Signed-in username for the mounted app, held in memory only (never in
// storage — panel-spa-plan §2). The auth gate sets it from
// GET /panel/api/auth/me; login/setup set it on success; logout and a
// session 401 clear it. Outside the provider (unit tests rendering a page
// or the sidebar alone) a no-op fallback keeps components renderable.

export interface AuthApi {
  username: Accessor<string | null>;
  setUsername: (username: string | null) => void;
  markAuthenticated: (username: string) => void;
  markUnauthenticated: () => void;
}

const AuthContext = createContext<AuthApi | null>(null);

const fallback: AuthApi = {
  username: () => null,
  setUsername: () => undefined,
  markAuthenticated: () => undefined,
  markUnauthenticated: () => undefined,
};

export function useAuth(): AuthApi {
  return useContext(AuthContext) ?? fallback;
}

export function AuthProvider(props: { children: JSX.Element }) {
  const [username, setUsername] = createSignal<string | null>(null);
  const api: AuthApi = {
    username,
    setUsername,
    markAuthenticated: (name) => setUsername(name),
    markUnauthenticated: () => setUsername(null),
  };
  return <AuthContext.Provider value={api}>{props.children}</AuthContext.Provider>;
}
