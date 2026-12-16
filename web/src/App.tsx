import { Route, Router, A } from "@solidjs/router";
import { House } from "lucide-solid";
import { AuthGate } from "./auth/AuthGate";
import { EmptyState } from "./ui/EmptyState";
import { buttonClass } from "./ui/Button";
import { HomePage } from "./pages/Home";
import { DevicesPage } from "./pages/Devices";
import { GithubPage } from "./pages/Github";
import { WebhooksPage } from "./pages/Webhooks";
import { ConfigListPage } from "./pages/ConfigList";
import { ConfigEditorPage, ConfigNewPage } from "./pages/ConfigEditor";
import { ConfigRevisionPage } from "./pages/ConfigRevision";
import { PartialsPage } from "./pages/Partials";
import { SimulatorPage } from "./pages/Simulator";
import { ActivityPage } from "./pages/Activity";
import { ActivityDetailPage } from "./pages/ActivityDetail";
import { InboxPage } from "./pages/Inbox";
import { SystemPage } from "./pages/System";
import { LoginPage } from "./pages/Login";
import { SetupPage } from "./pages/Setup";
import { AccountPage } from "./pages/Account";
import { DeviceApprovePage } from "./pages/DeviceApprove";
import { usePageTitle } from "./pages/format";

// Router root is the auth gate: it probes /panel/api/auth/me, renders the
// login/setup pages bare when unauthenticated, and wraps every other page
// in the sidebar layout once a session exists (docs/auth-plan.md §5).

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
    <Router base="/panel" root={AuthGate}>
      <Route path="/login" component={LoginPage} />
      <Route path="/setup" component={SetupPage} />
      <Route path="/" component={HomePage} />
      <Route path="/devices" component={DevicesPage} />
      <Route path="/github" component={GithubPage} />
      <Route path="/webhooks" component={WebhooksPage} />
      <Route path="/config" component={ConfigListPage} />
      <Route path="/config/new" component={ConfigNewPage} />
      <Route path="/config/:projectId" component={ConfigEditorPage} />
      <Route path="/config/:projectId/revisions/:version" component={ConfigRevisionPage} />
      <Route path="/partials" component={PartialsPage} />
      <Route path="/simulator" component={SimulatorPage} />
      <Route path="/activity" component={ActivityPage} />
      <Route path="/activity/:runId" component={ActivityDetailPage} />
      <Route path="/inbox" component={InboxPage} />
      <Route path="/system" component={SystemPage} />
      <Route path="/account" component={AccountPage} />
      <Route path="/device" component={DeviceApprovePage} />
      <Route path="*" component={NotFoundPage} />
    </Router>
  );
}
