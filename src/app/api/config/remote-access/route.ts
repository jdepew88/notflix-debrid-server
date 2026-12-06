import fs from "fs";
import { NextRequest, NextResponse } from "next/server";
import { requireConfigAccess } from "@/lib/config-access";
import { dataDir, saveSecrets, secrets, serverConfig, updateConfig } from "@/lib/install/runtime";
import { readEngineConfig } from "@/lib/install/config.mjs";
import { CERT_MODES, caddyPath, normalizeRemoteAccess, parseRemoteHost, remotePlan, validAcmeEmail, validRemotePort } from "@/lib/install/remote-access.mjs";
import { listenStatus } from "@/lib/install/status";
import { crossSiteRefusal } from "@/lib/notifications/http";
import { proxySupervisor, remoteAccessView } from "@/lib/remote-access-server";
import { verifyCloudflareToken } from "@/lib/cloudflare-token";

export const dynamic = "force-dynamic";

/** Settings → Remote Access. Owner only (never the setup-code holder: remote access comes after setup). */
export async function GET(request: NextRequest) {
  const access = await requireConfigAccess(request);
  if (access instanceof NextResponse) return access;
  return NextResponse.json(await remoteAccessView(request));
}

export async function PUT(request: NextRequest) {
  const access = await requireConfigAccess(request);
  if (access instanceof NextResponse) return access;
  const refused = crossSiteRefusal(request);
  if (refused) return refused;
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const current = serverConfig().remoteAccess;
  const errors: Record<string, string> = {};
  const str = (k: string, fallback: string) => (body[k] === undefined ? fallback : String(body[k] ?? "").trim());
  const bool = (k: string, fallback: boolean) => (typeof body[k] === "boolean" ? (body[k] as boolean) : fallback);

  const hostInput = str("host", current.host);
  const host = hostInput ? parseRemoteHost(hostInput.replace(/^https?:\/\//i, "").replace(/\/+$/, "")) : null;
  if (hostInput && !host) {
    errors.host = "Enter only a DNS name (notflix.example.com) or an IP address (203.0.113.10, 2001:db8::10), without https://, a port or a path.";
  }
  const port = body.port === undefined ? current.port : Number(body.port);
  const webPort = listenStatus()?.port ?? serverConfig().server.port;
  const enginePort = readEngineConfig(dataDir()).port;
  if (!validRemotePort(port)) errors.port = "Use a port from 1 to 65535 (for example 4469).";
  else if (port === webPort) errors.port = `Port ${port} is the web server's own port.`;
  else if (port === enginePort) errors.port = `Port ${port} is the media engine's port.`;

  const certMode = str("certMode", current.certMode);
  if (!(CERT_MODES as readonly string[]).includes(certMode)) errors.certMode = "Choose how the certificate is obtained.";
  const acmeEmail = str("acmeEmail", current.acmeEmail);
  if (!validAcmeEmail(acmeEmail)) errors.acmeEmail = "Enter an email address, or leave it empty.";
  const certFile = str("certFile", current.certFile);
  const keyFile = str("keyFile", current.keyFile);
  if (certFile && !caddyPath(certFile)) errors.certFile = "Enter the full path of the certificate file (no quotes or braces).";
  if (keyFile && !caddyPath(keyFile)) errors.keyFile = "Enter the full path of the private key file (no quotes or braces).";
  const customCaddy = str("caddyPath", current.caddyPath);
  if (customCaddy && !caddyPath(customCaddy)) errors.caddyPath = "Enter the full path of caddy.exe, or leave it empty to use the one Notflix installs.";
  else if (customCaddy && !fs.existsSync(customCaddy)) errors.caddyPath = `There is no file at ${customCaddy}.`;
  const bindAddress = str("bindAddress", current.bindAddress);

  // Write-only credential: a new value replaces the stored one; clearCloudflareToken removes it.
  const newToken = typeof body.cloudflareApiToken === "string" ? body.cloudflareApiToken.trim() : "";
  let tokenNote: string | null = null;
  if (newToken) {
    if (!/^[A-Za-z0-9_-]{20,200}$/.test(newToken)) errors.cloudflareApiToken = "That doesn't look like a Cloudflare API token.";
    else {
      const verdict = await verifyCloudflareToken(newToken, host?.kind === "dns" ? host.host : null);
      if (!verdict.ok) errors.cloudflareApiToken = verdict.message;
      else tokenNote = verdict.message;
    }
  }

  if (Object.keys(errors).length) return NextResponse.json({ error: "Please fix the highlighted fields.", errors }, { status: 400 });

  const next = normalizeRemoteAccess({
    ...current,
    enabled: bool("enabled", current.enabled),
    host: host?.host ?? "",
    port,
    bindAddress,
    certMode,
    acmeEmail,
    acmeStaging: bool("acmeStaging", current.acmeStaging),
    certFile,
    keyFile,
    caddyPath: customCaddy,
    allowRemoteAdmin: bool("allowRemoteAdmin", current.allowRemoteAdmin),
  });
  const hasToken = newToken ? true : body.clearCloudflareToken === true ? false : Boolean(secrets().cloudflareApiToken);
  if (next.enabled) {
    const plan = remotePlan(next, { webPort, enginePort, cloudflareToken: hasToken, fileExists: (p) => fs.existsSync(p) });
    if (plan.problems.length) {
      return NextResponse.json({ error: plan.problems[0], errors: { enabled: plan.problems.join(" ") } }, { status: 400 });
    }
  }

  if (newToken) saveSecrets({ cloudflareApiToken: newToken });
  else if (body.clearCloudflareToken === true) saveSecrets({ cloudflareApiToken: "" });
  updateConfig((cfg) => {
    cfg.remoteAccess = next;
  });
  // server.mjs follows server.json by itself; a token change alone doesn't touch that file.
  await proxySupervisor()?.apply(null);
  return NextResponse.json({ ...(await remoteAccessView(request)), notice: tokenNote });
}
