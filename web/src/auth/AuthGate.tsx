import type { JSX } from "solid-js";
import { createSignal, Match, onCleanup, onMount, Switch } from "solid-js";
import { useLocation, useNavigate, useSearchParams } from "@solidjs/router";
import { api, setUnauthorizedHandler } from "../api/client";
import { ErrorState } from "../ui/ErrorState";
import { Sidebar } from "../ui/Sidebar";
import { ToastProvider } from "../ui/Toast";
import { AuthProvider, useAuth } from "./context";
import {
  internalPathForPanelPath,
  loginPathWithNext,
  nextToInternalPath,
  panelPathForLocation,
} from "./returnPath";
import { useI18n } from "../i18n";
import { errorMessage } from "../pages/format";

// Auth gate (docs/auth-plan.md §5): on load, probe GET /panel/api/auth/me.
//   - session valid      -> render the app (sidebar layout)
//   - setupRequired      -> route to /panel/setup
//   - 401 otherwise      -> route to /panel/login carrying `next`
// The public pages (/login, /setup) render bare, without the sidebar, and
// remain reachable while unauthenticated. Any later API session-401 is
// routed here through the client's unauthorized handler: mark the session
// gone and go to /panel/login preserving the intended path — never a page
// reload, and never a loop (already on an auth page = no-op).

/** Internal route path for the current location (base prefix stripped). */
function useInternalPath(): () => string {
  const location = useLocation();
  return () => internalPathForPanelPath(location.pathname);
}

function isPublicPath(internal: string): boolean {
  return internal === "/login" || internal === "/setup";
}

function AuthGateInner(props: { children?: JSX.Element }) {
  const auth = useAuth();
  const i18n = useI18n();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const internalPath = useInternalPath();
  const [checking, setChecking] = createSignal(true);
  const [checkError, setCheckError] = createSignal<string | null>(null);

  const intendedPanelPath = (): string =>
    panelPathForLocation(location.pathname, location.search ?? "");

  const goToLogin = () => {
    auth.markUnauthenticated();
    if (isPublicPath(internalPath())) return;
    navigate(loginPathWithNext(intendedPanelPath()), { replace: true });
  };

  const checkAuth = async (): Promise<void> => {
    setChecking(true);
    setCheckError(null);
    try {
      const { status, body } = await api.authMe();
      if (body.i18n !== undefined) i18n.applyServerI18n(body.i18n);
      const current = internalPath();
      if (status === 200 && body.username !== null && body.username !== "") {
        auth.markAuthenticated(body.username);
        setChecking(false);
        if (isPublicPath(current)) {
          // Already signed in: leave the auth pages for the intended path.
          navigate(nextToInternalPath(searchParams.next), { replace: true });
        }
        return;
      }
      auth.markUnauthenticated();
      setChecking(false);
      if (body.setupRequired) {
        if (current !== "/setup") navigate("/setup", { replace: true });
        return;
      }
      if (!isPublicPath(current)) {
        navigate(loginPathWithNext(intendedPanelPath()), { replace: true });
      }
    } catch (error) {
      setChecking(false);
      setCheckError(errorMessage(error, i18n.t("auth.checkNetwork"), i18n.t));
    }
  };

  onMount(() => {
    setUnauthorizedHandler(goToLogin);
    void checkAuth();
  });

  onCleanup(() => {
    setUnauthorizedHandler(null);
  });

  const splash = (
    <main class="auth-shell">
      <div class="auth-card" role="status" aria-label={i18n.t("auth.checkingStatusAria")}>
        <p class="auth-title">ForgeRelay</p>
        <p class="muted">{i18n.t("auth.checkingStatus")}</p>
        <span class="skeleton skeleton-block" aria-hidden="true" />
      </div>
    </main>
  );

  return (
    <ToastProvider>
      <Switch>
        <Match when={checking()}>{splash}</Match>
        <Match when={checkError() !== null}>
          <main class="auth-shell">
            <div class="auth-card">
              <ErrorState
                title={i18n.t("auth.checkFailed")}
                message={checkError() ?? ""}
                onRetry={() => void checkAuth()}
              />
            </div>
          </main>
        </Match>
        <Match when={isPublicPath(internalPath())}>{props.children}</Match>
        <Match when={auth.username() !== null}>
          <Sidebar>{props.children}</Sidebar>
        </Match>
        <Match when={true}>{splash}</Match>
      </Switch>
    </ToastProvider>
  );
}

/** Router root: auth context + gate + (inside) toast/sidebar layout. */
export function AuthGate(props: { children?: JSX.Element }) {
  return (
    <AuthProvider>
      <AuthGateInner>{props.children}</AuthGateInner>
    </AuthProvider>
  );
}
