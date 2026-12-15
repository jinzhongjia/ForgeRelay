import type { Component, JSX } from "solid-js";
import { createResource, For, Show } from "solid-js";
import { A, useLocation } from "@solidjs/router";
import {
  Activity,
  FlaskConical,
  GitBranch,
  Globe,
  House,
  Inbox,
  MonitorSmartphone,
  ServerCog,
  SlidersHorizontal,
  User,
  Zap,
} from "lucide-solid";
import { api } from "../api/client";
import { safeHttpsUrl } from "../pages/format";

interface NavItem {
  href: string;
  label: string;
  icon: Component<{ class?: string; size?: number }>;
}

const NAV_ITEMS: readonly NavItem[] = [
  { href: "/", label: "首页", icon: House },
  { href: "/devices", label: "设备", icon: MonitorSmartphone },
  { href: "/github", label: "GitHub", icon: GitBranch },
  { href: "/config", label: "配置", icon: SlidersHorizontal },
  { href: "/simulator", label: "模拟器", icon: FlaskConical },
  { href: "/activity", label: "活动", icon: Activity },
  { href: "/inbox", label: "未匹配", icon: Inbox },
  { href: "/system", label: "系统", icon: ServerCog },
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

/** Persistent red banner shown on every page while the dev login bypass is on (S1). */
export function DevBypassBanner(props: { active: boolean }) {
  return (
    <Show when={props.active}>
      <p class="dev-bypass-banner" role="alert">
        开发免登录已开启（DEV_ALLOW_UNAUTHENTICATED=1），面板无需登录即可访问——生产环境必须关闭
      </p>
    </Show>
  );
}

export function Sidebar(props: { children: JSX.Element }) {
  const location = useLocation();
  const [me] = createResource(() => api.me());

  const currentPath = () => routePath(location.pathname);
  const publicUrl = () => me()?.publicUrl ?? "";
  const safePublicUrl = () => safeHttpsUrl(publicUrl());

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
          <span class="footer-line" title={me()?.email ?? ""}>
            <User size={14} aria-hidden="true" />
            <span>{me()?.email ?? "…"}</span>
          </span>
          <span class="footer-line" title={publicUrl()}>
            <Globe size={14} aria-hidden="true" />
            {safePublicUrl() !== null ? (
              <a href={safePublicUrl()!} target="_blank" rel="noopener noreferrer">
                {publicUrl()}
              </a>
            ) : (
              <span>{publicUrl() || "…"}</span>
            )}
          </span>
        </div>
      </aside>
      <div class="main-area">
        <div class="page-inner">
          <DevBypassBanner active={me()?.devBypass === true} />
          {props.children}
        </div>
      </div>
    </div>
  );
}
