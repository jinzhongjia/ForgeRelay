import type { Component, JSX } from "solid-js";
import { createSignal, For } from "solid-js";
import { A, useLocation, useNavigate } from "@solidjs/router";
import {
  Activity,
  FileText,
  FlaskConical,
  GitBranch,
  House,
  Inbox,
  KeyRound,
  LogOut,
  MonitorSmartphone,
  ServerCog,
  ShieldCheck,
  SlidersHorizontal,
  User,
  Zap,
} from "lucide-solid";
import { api as defaultApi } from "../api/client";
import type { ApiClient } from "../api/client";
import { useAuth } from "../auth/context";
import { Button } from "./Button";

interface NavItem {
  href: string;
  label: string;
  icon: Component<{ class?: string; size?: number }>;
}

export const NAV_ITEMS: readonly NavItem[] = [
  { href: "/", label: "首页", icon: House },
  { href: "/devices", label: "设备", icon: MonitorSmartphone },
  { href: "/github", label: "GitHub", icon: GitBranch },
  { href: "/webhooks", label: "Webhooks", icon: Zap },
  { href: "/config", label: "配置", icon: SlidersHorizontal },
  { href: "/partials", label: "提示词片段", icon: FileText },
  { href: "/simulator", label: "模拟器", icon: FlaskConical },
  { href: "/activity", label: "活动", icon: Activity },
  { href: "/inbox", label: "未匹配", icon: Inbox },
  { href: "/system", label: "系统", icon: ServerCog },
  { href: "/account", label: "账户与安全", icon: ShieldCheck },
  { href: "/device", label: "设备授权", icon: KeyRound },
];

/** Strip the /panel base when present so active-state checks work either way. */
function routePath(pathname: string): string {
  const stripped = pathname.replace(/^\/panel(?=\/|$)/, "");
  return stripped === "" ? "/" : stripped;
}

/** Exact match for the root item, prefix match for everything else. */
export function isNavActive(itemHref: string, current: string): boolean {
  if (itemHref === "/") return current === "/";
  return current === itemHref || current.startsWith(`${itemHref}/`);
}

export function Sidebar(props: { children: JSX.Element; client?: ApiClient }) {
  const location = useLocation();
  const navigate = useNavigate();
  const auth = useAuth();
  const client = props.client ?? defaultApi;
  const [loggingOut, setLoggingOut] = createSignal(false);

  const currentPath = () => routePath(location.pathname);

  const logout = async () => {
    if (loggingOut()) return;
    setLoggingOut(true);
    try {
      await client.logout();
    } catch {
      // Session already gone (or network down): still leave for the login
      // page — the server-side session, if any, is revoked by the call
      // above when it succeeds, and a 401 routes here via the auth gate.
    } finally {
      auth.markUnauthenticated();
      setLoggingOut(false);
      navigate("/login", { replace: true });
    }
  };

  return (
    <div class="app-shell">
      <aside class="sidebar">
        <div class="brand">
          <span class="brand-mark" aria-hidden="true">
            <Zap size={18} />
          </span>
          <span class="brand-text">
            <span class="brand-name">ForgeRelay</span>
            <span class="brand-sub">Paseo Hub 管理面板</span>
          </span>
        </div>
        <nav class="side-nav" aria-label="主导航">
          <For each={NAV_ITEMS}>
            {(item) => {
              const Icon = item.icon;
              const active = () => isNavActive(item.href, currentPath());
              return (
                <A
                  href={item.href}
                  end={item.href === "/"}
                  class="nav-item"
                  activeClass="is-active"
                  aria-current={active() ? "page" : undefined}
                >
                  <Icon size={18} />
                  <span>{item.label}</span>
                </A>
              );
            }}
          </For>
        </nav>
        <div class="sidebar-footer">
          <span class="footer-line" title={auth.username() ?? ""}>
            <User size={14} aria-hidden="true" />
            <span>{auth.username() ?? "…"}</span>
          </span>
          <span class="footer-line">
            <Button
              variant="ghost"
              size="sm"
              loading={loggingOut()}
              disabled={loggingOut()}
              onClick={() => void logout()}
            >
              <LogOut size={14} />
              退出登录
            </Button>
          </span>
        </div>
      </aside>
      <div class="main-area">
        <div class="page-inner">{props.children}</div>
      </div>
    </div>
  );
}
