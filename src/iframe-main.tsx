/** Entry of the Console iframe (index.html -> here): connects to the Console, then renders the view for the host's route. */
import { createRoot } from "react-dom/client";
import { SyncStateDashboard, resolveRoute } from "./console.tsx";
import { createHost } from "./ui/host.ts";
import "./ui/ui.css";

const host = createHost();
const el = document.getElementById("root");

if (el) {
  const root = createRoot(el);
  const render = (route: string): void => {
    const { params } = resolveRoute(route);
    // Keyed by account so a route change to another account remounts the page and reloads its data.
    root.render(<SyncStateDashboard key={params["account_id"] ?? ""} host={host} params={params} />);
  };
  // Render once the Console has sent its context (until then there is no origin to talk to), then follow route changes.
  void host.whenReady().then(() => {
    render(host.route());
    host.onRoute(render);
  });
}
