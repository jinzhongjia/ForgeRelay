import type { JSX } from "solid-js";
import { Route, Router } from "@solidjs/router";
import { House } from "lucide-solid";
import { Sidebar } from "./ui/Sidebar";
import { ToastProvider } from "./ui/Toast";
import { EmptyState } from "./ui/EmptyState";
import { buttonClass } from "./ui/Button";
import { A } from "@solidjs/router";
import { HomePage } from "./pages/Home";
import { DevicesPage } from "./pages/Devices";
import { GithubPage } from "./pages/Github";
import { ConfigListPage } from "./pages/ConfigList";
import { ConfigEditorPage, ConfigNewPage } from "./pages/ConfigEditor";
import { ConfigRevisionPage } from "./pages/ConfigRevision";
import { SimulatorPage } from "./pages/Simulator";
import { ActivityPage } from "./pages/Activity";
import { ActivityDetailPage } from "./pages/ActivityDetail";
import { InboxPage } from "./pages/Inbox";
import { SystemPage } from "./pages/System";
import { usePageTitle } from "./pages/format";

function RootLayout(props: { children?: JSX.Element }) {
  return (
    <ToastProvider>
      <Sidebar>{props.children}</Sidebar>
    </ToastProvider>
  );
}

function NotFoundPage() {
  usePageTitle("页面不存在");
  return (
    <EmptyState
      icon={House}
      title="页面不存在"
      description="该地址没有对应页面，请从左侧导航进入。"
      action={
        <A href="/" class={buttonClass({ variant: "primary" })}>
          返回首页
        </A>
      }
    />
  );
}

export default function App() {
  return (
    <Router base="/panel" root={RootLayout}>
      <Route path="/" component={HomePage} />
      <Route path="/devices" component={DevicesPage} />
      <Route path="/github" component={GithubPage} />
      <Route path="/config" component={ConfigListPage} />
      <Route path="/config/new" component={ConfigNewPage} />
      <Route path="/config/:projectId" component={ConfigEditorPage} />
      <Route path="/config/:projectId/revisions/:version" component={ConfigRevisionPage} />
      <Route path="/simulator" component={SimulatorPage} />
      <Route path="/activity" component={ActivityPage} />
      <Route path="/activity/:runId" component={ActivityDetailPage} />
      <Route path="/inbox" component={InboxPage} />
      <Route path="/system" component={SystemPage} />
      <Route path="*" component={NotFoundPage} />
    </Router>
  );
}
