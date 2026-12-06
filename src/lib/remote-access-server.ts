import "server-only";
import fs from "fs";
import type { NextRequest } from "next/server";
import { dataDir, secrets, serverConfig } from "@/lib/install/runtime";
import { readEngineConfig } from "@/lib/install/config.mjs";
import { CADDY_VERSION, isIpHost, isPrivateHost, remotePlan, remoteUrl } from "@/lib/install/remote-access.mjs";
import { inspectCaddy, proxyPaths } from "@/lib/install/proxy-supervisor.mjs";
import { readJson } from "@/lib/install/store.mjs";
import { secretHint } from "@/lib/install/secrets.mjs";
import { engineStatus, listenStatus } from "@/lib/install/status";

/** The supervisor server.mjs registered (route handlers run in the same process). */
export function proxySupervisor(): { apply(l: null): Promise<void>; probeNow(): Promise<void> } | null {
  return ((globalThis as Record<symbol, unknown>)[Symbol.for("notflix.proxy")] as ReturnType<typeof proxySupervisor>) ?? null;
}

function alive(pid: unknown): boolean {
  if (typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** True when this request itself came in through the managed HTTPS proxy. */
export function viaRemote(request: NextRequest): boolean {
  return request.headers.get("x-notflix-via") === "remote-https";
}

/**
 * Everything Settings → Remote Access shows. No secret is ever included: the Cloudflare token is
 * reported as configured plus its last four characters.
 */
export async function remoteAccessView(request: NextRequest) {
  const cfg = serverConfig();
  const ra = cfg.remoteAccess;
  const dir = dataDir();
  const engineCfg = readEngineConfig(dir);
  const token = secrets().cloudflareApiToken;
  const listening = listenStatus();
  const webPort = listening?.port ?? cfg.server.port;
  const plan = remotePlan(ra, { webPort, enginePort: engineCfg.port, cloudflareToken: Boolean(token), fileExists: (p) => fs.existsSync(p) });
  const pp = proxyPaths(dir);
  const rawStatus = readJson(pp.statusFile, null as Record<string, unknown> | null);
  // A status file left behind by a server that is no longer running says nothing about now.
  const proxy = rawStatus && alive(rawStatus.supervisorPid) ? rawStatus : { state: ra.enabled ? "unknown" : "off" };
  const [binary, engine] = await Promise.all([inspectCaddy(dir, ra), engineStatus(false).catch(() => ({ online: false }))]);
  return {
    config: ra,
    cloudflareToken: { configured: Boolean(token), hint: secretHint(token) },
    url: remoteUrl(ra),
    hostKind: ra.host ? (isIpHost(ra.host) ? "ip" : "dns") : null,
    hostPrivate: ra.host ? isPrivateHost(ra.host) : false,
    plan,
    proxy,
    binary: { ...binary, wantedVersion: `v${CADDY_VERSION}` },
    web: { port: webPort, host: listening?.host ?? null, allowLan: cfg.server.allowLan, running: Boolean(listening) },
    engine: { port: engineCfg.port, online: Boolean((engine as { online?: boolean }).online), bindAddress: "127.0.0.1" },
    openedRemotely: viaRemote(request),
  };
}
