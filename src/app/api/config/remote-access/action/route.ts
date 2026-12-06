import { NextRequest, NextResponse } from "next/server";
import { requireConfigAccess } from "@/lib/config-access";
import { dataDir, serverConfig } from "@/lib/install/runtime";
import { acmeEvents, checkListener, installCaddy, proxyPaths } from "@/lib/install/proxy-supervisor.mjs";
import { crossSiteRefusal } from "@/lib/notifications/http";
import { proxySupervisor, remoteAccessView } from "@/lib/remote-access-server";

export const dynamic = "force-dynamic";
// Downloading and verifying Caddy can take a while on a slow connection.
export const maxDuration = 300;

let installing = false;

/**
 * Settings → Remote Access actions (owner only):
 *  - { action: "install", flavor: "standard" | "cloudflare" } downloads and verifies Caddy;
 *  - { action: "check" } connects to the HTTPS listener on this computer and reports the certificate.
 */
export async function POST(request: NextRequest) {
  const access = await requireConfigAccess(request);
  if (access instanceof NextResponse) return access;
  const refused = crossSiteRefusal(request);
  if (refused) return refused;
  const body = (await request.json().catch(() => ({}))) as { action?: string; flavor?: string };

  if (body.action === "install") {
    const flavor = body.flavor === "cloudflare" ? "cloudflare" : body.flavor === "standard" ? "standard" : null;
    if (!flavor) return NextResponse.json({ error: "Choose which Caddy build to install." }, { status: 400 });
    if (installing) return NextResponse.json({ error: "Caddy is already being installed." }, { status: 409 });
    installing = true;
    const steps: string[] = [];
    try {
      await installCaddy(dataDir(), { flavor, log: (m) => steps.push(m) });
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : String(err), steps }, { status: 502 });
    } finally {
      installing = false;
    }
    await proxySupervisor()?.apply(null);
    return NextResponse.json({ ...(await remoteAccessView(request)), steps });
  }

  if (body.action === "check") {
    const ra = serverConfig().remoteAccess;
    if (!ra.enabled || !ra.host) return NextResponse.json({ error: "Turn remote access on first." }, { status: 409 });
    const [check] = await Promise.all([checkListener(ra), proxySupervisor()?.probeNow()]);
    return NextResponse.json({
      check,
      acme: acmeEvents(proxyPaths(dataDir()).logFile),
      // What this does not prove (shown next to the result).
      scope: "Checked from this computer. It shows that the listener works and which certificate it presents; it does not show whether your router forwards the port from the internet.",
    });
  }

  return NextResponse.json({ error: "Unknown action." }, { status: 400 });
}
