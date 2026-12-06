"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Copy, RefreshCw } from "lucide-react";
import { Button, Field, Notice, Pill, Toggle, api, fieldClass } from "@/components/setup/ui";

/**
 * Settings → Remote Access: the HTTPS listener (managed Caddy) that lets apps and browsers outside
 * the home network reach this server at https://<name>:<port>. Owner only; secrets are write-only.
 * It reports what it can check from this computer and says plainly what it cannot (the router).
 */

type CertMode = "dns-cloudflare" | "files" | "internal";

interface Cert {
  subject: string;
  issuer: string;
  sans: string[];
  validFrom: string;
  validTo: string;
  daysLeft: number;
  trusted: boolean;
  trustError: string | null;
  hostnameMatches: boolean;
}
interface ListenerCheck {
  checkedAt: string;
  listening: boolean;
  health: boolean;
  error: string | null;
  certificate: Cert | null;
}
interface ProxyStatus {
  state: string;
  message?: string | null;
  problems?: string[];
  warnings?: string[];
  since?: string;
  listener?: ListenerCheck | null;
  acme?: { lastSuccessAt: string | null; lastError: string | null; lastErrorAt: string | null };
}
interface RemoteView {
  config: {
    enabled: boolean;
    port: number;
    host: string;
    bindAddress: string;
    certMode: CertMode;
    acmeEmail: string;
    acmeStaging: boolean;
    certFile: string;
    keyFile: string;
    caddyPath: string;
    allowRemoteAdmin: boolean;
  };
  cloudflareToken: { configured: boolean; hint: string };
  url: string | null;
  hostKind: "ip" | "dns" | null;
  hostPrivate: boolean;
  plan: { problems: string[]; warnings: string[]; trusted: boolean };
  proxy: ProxyStatus;
  binary: { path: string; managed: boolean; exists: boolean; version: string | null; cloudflare: boolean; sha256: string | null; source: string | null; error: string | null; wantedVersion: string };
  web: { port: number; host: string | null; allowLan: boolean; running: boolean };
  engine: { port: number; online: boolean; bindAddress: string };
  openedRemotely: boolean;
  notice?: string | null;
}

const STATE_LABEL: Record<string, [string, "ok" | "warn" | "error" | "muted" | "info"]> = {
  off: ["Off", "muted"],
  starting: ["Starting", "info"],
  running: ["Listening", "ok"],
  "certificate-pending": ["Waiting for certificate", "warn"],
  "config-error": ["Needs configuration", "warn"],
  "binary-missing": ["Caddy not installed", "warn"],
  "port-conflict": ["Port in use", "error"],
  error: ["Stopped (error)", "error"],
  unknown: ["Unknown (Notflix not running?)", "muted"],
};

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-white/5 py-2 text-sm last:border-0">
      <span className="text-netflix-light-gray">{label}</span>
      <span className="text-right">{children}</span>
    </div>
  );
}

function CertificateRows({ cert }: { cert: Cert }) {
  return (
    <>
      <Row label="Certificate">
        {cert.trusted ? <Pill tone="ok">Trusted</Pill> : <Pill tone="error">Not trusted</Pill>}{" "}
        <span className="text-netflix-light-gray">{cert.trustError ?? ""}</span>
      </Row>
      <Row label="Valid for">{cert.sans.join(", ") || cert.subject}</Row>
      <Row label="Issued by">{cert.issuer}</Row>
      <Row label="Expires">
        {new Date(cert.validTo).toLocaleString()}{" "}
        <Pill tone={cert.daysLeft < 7 ? "error" : cert.daysLeft < 20 ? "warn" : "muted"}>{cert.daysLeft} days left</Pill>
      </Row>
    </>
  );
}

export function RemoteAccessPanel() {
  const [view, setView] = useState<RemoteView | null>(null);
  const [form, setForm] = useState({
    enabled: false,
    host: "",
    port: "4469",
    certMode: "dns-cloudflare" as CertMode,
    acmeEmail: "",
    acmeStaging: false,
    certFile: "",
    keyFile: "",
    caddyPath: "",
    bindAddress: "",
    allowRemoteAdmin: false,
    cloudflareApiToken: "",
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [check, setCheck] = useState<{ check: ListenerCheck; scope: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const apply = useCallback((data: RemoteView) => {
    setView(data);
    const c = data.config;
    setForm((f) => ({
      ...f,
      enabled: c.enabled,
      host: c.host.includes(":") ? `[${c.host}]` : c.host,
      port: String(c.port),
      certMode: c.certMode,
      acmeEmail: c.acmeEmail,
      acmeStaging: c.acmeStaging,
      certFile: c.certFile,
      keyFile: c.keyFile,
      caddyPath: c.caddyPath,
      bindAddress: c.bindAddress,
      allowRemoteAdmin: c.allowRemoteAdmin,
      cloudflareApiToken: "",
    }));
  }, []);

  const load = useCallback(async () => {
    const { ok, data } = await api<RemoteView>("/api/config/remote-access");
    if (!ok) {
      setMessage({ tone: "error", text: data.error ?? "Could not load the remote access settings." });
      return;
    }
    apply(data);
  }, [apply]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads data when mounted
    void load();
  }, [load]);

  // While the proxy is starting or waiting for its certificate, refresh the status.
  const pendingState = view?.proxy.state === "starting" || view?.proxy.state === "certificate-pending";
  useEffect(() => {
    if (!pendingState) return;
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [pendingState, load]);

  if (!view) {
    return message ? (
      <Notice tone="error">{message.text}</Notice>
    ) : (
      <div className="py-6 text-sm text-netflix-light-gray">Loading…</div>
    );
  }

  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));

  const save = async (patch: Partial<typeof form> = {}) => {
    const f = { ...form, ...patch };
    setBusy("save");
    setErrors({});
    setMessage(null);
    const body: Record<string, unknown> = {
      enabled: f.enabled,
      host: f.host.trim(),
      port: Number(f.port),
      certMode: f.certMode,
      acmeEmail: f.acmeEmail.trim(),
      acmeStaging: f.acmeStaging,
      certFile: f.certFile.trim(),
      keyFile: f.keyFile.trim(),
      caddyPath: f.caddyPath.trim(),
      bindAddress: f.bindAddress.trim(),
      allowRemoteAdmin: f.allowRemoteAdmin,
    };
    if (f.cloudflareApiToken.trim()) body.cloudflareApiToken = f.cloudflareApiToken.trim();
    const { ok, data } = await api<RemoteView>("/api/config/remote-access", { method: "PUT", body });
    setBusy(null);
    if (!ok) {
      setErrors(data.errors ?? {});
      setMessage({ tone: "error", text: data.error ?? "Could not save." });
      return;
    }
    apply(data);
    setMessage({ tone: "ok", text: `Saved.${data.notice ? ` ${data.notice}` : ""}` });
  };

  const removeToken = async () => {
    setBusy("token");
    const { ok, data } = await api<RemoteView>("/api/config/remote-access", { method: "PUT", body: { clearCloudflareToken: true, enabled: form.certMode === "dns-cloudflare" ? false : form.enabled } });
    setBusy(null);
    if (ok) apply(data);
    setMessage(ok ? { tone: "ok", text: "Cloudflare token removed." } : { tone: "error", text: data.error ?? "Could not remove the token." });
  };

  const install = async (flavor: "standard" | "cloudflare") => {
    setBusy(`install-${flavor}`);
    setMessage({ tone: "warn", text: "Downloading and verifying Caddy… this can take a minute." });
    const { ok, data } = await api<RemoteView & { steps?: string[] }>("/api/config/remote-access/action", { method: "POST", body: { action: "install", flavor } });
    setBusy(null);
    if (!ok) {
      setMessage({ tone: "error", text: data.error ?? "Could not install Caddy." });
      return;
    }
    apply(data);
    setMessage({ tone: "ok", text: (data.steps ?? []).slice(-1)[0] ?? "Caddy installed." });
  };

  const runCheck = async () => {
    setBusy("check");
    const { ok, data } = await api<{ check: ListenerCheck; scope: string }>("/api/config/remote-access/action", { method: "POST", body: { action: "check" } });
    setBusy(null);
    if (!ok) {
      setMessage({ tone: "error", text: (data as { error?: string }).error ?? "Check failed." });
      return;
    }
    setCheck(data);
    void load();
  };

  const copyUrl = async () => {
    if (!view.url) return;
    try {
      await navigator.clipboard.writeText(view.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setMessage({ tone: "warn", text: `Copy this address: ${view.url}` });
    }
  };

  const [stateLabel, stateTone] = STATE_LABEL[view.proxy.state] ?? [view.proxy.state, "muted"];
  const listener = check?.check ?? view.proxy.listener ?? null;
  const cert = listener?.certificate ?? null;
  const needsCloudflareBuild = form.certMode === "dns-cloudflare" && view.binary.exists && !view.binary.error && !view.binary.cloudflare;

  return (
    <div className="space-y-6" data-testid="remote-access-panel">
      {view.openedRemotely && (
        <Notice tone="info">
          You opened this page through remote access. {view.config.allowRemoteAdmin ? "Changes are allowed remotely." : "Changes are only possible at home (or after allowing remote administration there)."}
        </Notice>
      )}

      <div className="rounded-md bg-white/[0.03] p-3 ring-1 ring-white/10" data-testid="remote-status">
        <Row label="Web application">
          {view.web.running ? <Pill tone="ok">Running</Pill> : <Pill tone="warn">Not running</Pill>} <span className="text-netflix-light-gray">port {view.web.port}{view.web.host === "127.0.0.1" ? " (this computer only)" : ""}</span>
        </Row>
        <Row label="Media engine">
          {view.engine.online ? <Pill tone="ok">Running</Pill> : <Pill tone="warn">Offline</Pill>} <span className="text-netflix-light-gray">127.0.0.1:{view.engine.port}, never exposed</span>
        </Row>
        <Row label="HTTPS proxy (Caddy)">
          <Pill tone={stateTone}>{stateLabel}</Pill>
          {view.proxy.state === "running" && <span className="text-netflix-light-gray"> on port {view.config.port}</span>}
        </Row>
        {view.proxy.message && view.proxy.state !== "running" && <p className="py-2 text-sm text-amber-200">{view.proxy.message}</p>}
        {cert && <CertificateRows cert={cert} />}
        {view.proxy.acme?.lastError && (
          <Row label="Last certificate error">
            <span className="text-red-300">{view.proxy.acme.lastError}</span>
          </Row>
        )}
        {view.proxy.acme?.lastSuccessAt && <Row label="Certificate last issued or renewed">{new Date(view.proxy.acme.lastSuccessAt).toLocaleString()}</Row>}
        <Row label="Reachable from the internet">
          <span className="text-netflix-light-gray">Not verified: Notflix can&apos;t test your router from inside your network.</span>
        </Row>
      </div>

      {view.url && (
        <div className="flex flex-wrap items-center gap-3 rounded-md bg-white/[0.04] p-3 ring-1 ring-white/10">
          <div className="min-w-0 flex-1">
            <div className="text-xs uppercase tracking-wide text-netflix-gray">Remote connection address</div>
            <code className="break-all text-base" data-testid="remote-url">
              {view.url}
            </code>
          </div>
          <Button variant="secondary" onClick={() => void copyUrl()}>
            <Copy className="mr-1 inline h-4 w-4" aria-hidden /> {copied ? "Copied" : "Copy"}
          </Button>
        </div>
      )}

      <form
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <Toggle
          id="ra-enabled"
          label="Enable remote HTTPS listener"
          checked={form.enabled}
          onChange={(v) => set({ enabled: v })}
          description={`Notflix answers HTTPS on port ${form.port || "4469"} through a managed Caddy proxy that forwards only to the web application. Your router must forward that TCP port to this computer; Notflix never changes your router, firewall or DNS.`}
        />

        <div className="grid gap-5 sm:grid-cols-[1fr_9rem]">
          <Field id="ra-host" label="Hostname or IP" error={errors.host} hint="The name clients enter, e.g. notflix.example.com (a DNS A/AAAA record pointing to your public IP). A raw public IP needs a certificate valid for that IP.">
            <input id="ra-host" className={fieldClass} value={form.host} onChange={(e) => set({ host: e.target.value })} placeholder="notflix.example.com" autoComplete="off" spellCheck={false} aria-invalid={Boolean(errors.host)} />
          </Field>
          <Field id="ra-port" label="HTTPS port" error={errors.port} hint="Default 4469.">
            <input id="ra-port" className={fieldClass} inputMode="numeric" value={form.port} onChange={(e) => set({ port: e.target.value.replace(/\D/g, "").slice(0, 5) })} aria-invalid={Boolean(errors.port)} />
          </Field>
        </div>

        <Field id="ra-mode" label="Certificate" error={errors.certMode}>
          <select id="ra-mode" className={fieldClass} value={form.certMode} onChange={(e) => set({ certMode: e.target.value as CertMode })}>
            <option value="dns-cloudflare">Automatic: Let&apos;s Encrypt through Cloudflare DNS (DNS-01, no ports 80/443 needed)</option>
            <option value="files">Certificate files I manage (any authority, any DNS provider, IP certificates)</option>
            <option value="internal">Test certificate (untrusted: apps will refuse it)</option>
          </select>
        </Field>

        {form.certMode === "dns-cloudflare" && (
          <div className="space-y-4 rounded-md bg-white/[0.03] p-3 ring-1 ring-white/10">
            <p className="text-sm text-netflix-light-gray">
              Caddy proves you control the name by creating a temporary DNS TXT record through the Cloudflare API, and renews the certificate automatically. Your DNS A
              record can stay &quot;DNS only&quot; (grey cloud); Cloudflare&apos;s proxy and tunnels are not used. DNS-01 certificates are for names only, never for IP addresses.
            </p>
            <Field
              id="ra-token"
              label="Cloudflare API token"
              error={errors.cloudflareApiToken}
              hint={
                view.cloudflareToken.configured
                  ? `Saved (${view.cloudflareToken.hint}). Enter a new token to replace it. It is stored encrypted and never shown again.`
                  : "Create a token with Zone → Zone → Read and Zone → DNS → Edit, limited to your zone. Stored encrypted; never shown again."
              }
            >
              <input id="ra-token" type="password" className={fieldClass} value={form.cloudflareApiToken} onChange={(e) => set({ cloudflareApiToken: e.target.value })} autoComplete="new-password" spellCheck={false} aria-invalid={Boolean(errors.cloudflareApiToken)} />
            </Field>
            {view.cloudflareToken.configured && (
              <Button variant="ghost" onClick={() => void removeToken()} busy={busy === "token"}>
                Remove saved token
              </Button>
            )}
            <Field id="ra-email" label="Email for the certificate authority (optional)" error={errors.acmeEmail} hint="Let's Encrypt uses it only for important notices about your certificates.">
              <input id="ra-email" className={fieldClass} value={form.acmeEmail} onChange={(e) => set({ acmeEmail: e.target.value })} placeholder="you@example.com" autoComplete="email" aria-invalid={Boolean(errors.acmeEmail)} />
            </Field>
            <Toggle id="ra-staging" label="Use Let's Encrypt staging (test certificates)" checked={form.acmeStaging} onChange={(v) => set({ acmeStaging: v })} description="For trying the setup without rate limits. Clients do not trust staging certificates." />
          </div>
        )}

        {form.certMode === "files" && (
          <div className="space-y-4 rounded-md bg-white/[0.03] p-3 ring-1 ring-white/10">
            <p className="text-sm text-netflix-light-gray">
              Use certificates you obtain yourself (for example with win-acme, certbot or acme.sh and your DNS provider, or an IP-address certificate). When the files change,
              Notflix restarts the proxy within a minute to load them; playing videos reconnect.
            </p>
            <Field id="ra-cert" label="Certificate file (PEM, with chain)" error={errors.certFile}>
              <input id="ra-cert" className={fieldClass} value={form.certFile} onChange={(e) => set({ certFile: e.target.value })} placeholder="C:\Certificates\notflix\fullchain.pem" spellCheck={false} aria-invalid={Boolean(errors.certFile)} />
            </Field>
            <Field id="ra-key" label="Private key file (PEM)" error={errors.keyFile} hint="Keep it outside the Notflix application folder, readable only by the account running Notflix.">
              <input id="ra-key" className={fieldClass} value={form.keyFile} onChange={(e) => set({ keyFile: e.target.value })} placeholder="C:\Certificates\notflix\privkey.pem" spellCheck={false} aria-invalid={Boolean(errors.keyFile)} />
            </Field>
          </div>
        )}

        <details className="rounded-md bg-white/[0.02] p-3 ring-1 ring-white/10">
          <summary className="cursor-pointer text-sm font-semibold">Advanced</summary>
          <div className="mt-4 space-y-4">
            <Toggle
              id="ra-admin"
              label="Allow changing server settings through remote access"
              checked={form.allowRemoteAdmin}
              onChange={(v) => set({ allowRemoteAdmin: v })}
              description="Off by default: through the remote listener, server settings, credentials and accounts can be viewed but only changed at home. First-run setup is never available remotely."
            />
            <Field id="ra-bind" label="Listen on address (optional)" error={errors.bindAddress} hint="Empty = all network adapters. Enter one local address to listen only there.">
              <input id="ra-bind" className={fieldClass} value={form.bindAddress} onChange={(e) => set({ bindAddress: e.target.value })} placeholder="all adapters" spellCheck={false} />
            </Field>
            <Field id="ra-caddy" label="Use my own caddy.exe (optional)" error={errors.caddyPath} hint="For example one you built with xcaddy. Empty = the copy Notflix installs and verifies.">
              <input id="ra-caddy" className={fieldClass} value={form.caddyPath} onChange={(e) => set({ caddyPath: e.target.value })} placeholder="C:\Tools\caddy.exe" spellCheck={false} aria-invalid={Boolean(errors.caddyPath)} />
            </Field>
          </div>
        </details>

        {[...view.plan.problems.map((p) => ["warn", p] as const), ...view.plan.warnings.map((w) => ["info", w] as const)].map(([tone, text]) => (
          <Notice key={text} tone={tone}>
            {text}
          </Notice>
        ))}
        {errors.enabled && <Notice tone="error">{errors.enabled}</Notice>}
        {message && <Notice tone={message.tone}>{message.text}</Notice>}

        <div className="flex flex-wrap justify-end gap-3">
          {view.config.enabled && (
            <Button variant="secondary" onClick={() => void runCheck()} busy={busy === "check"}>
              <RefreshCw className="mr-1 inline h-4 w-4" aria-hidden /> Check the listener
            </Button>
          )}
          <Button type="submit" busy={busy === "save"}>
            Save remote access
          </Button>
        </div>
      </form>

      {check && (
        <Notice tone={check.check.health && check.check.certificate?.trusted ? "ok" : "warn"}>
          {check.check.health ? "The listener answers as Notflix." : check.check.error ?? "The listener did not answer."}{" "}
          {check.check.certificate && !check.check.certificate.trusted ? `Clients will refuse this certificate: ${check.check.certificate.trustError}. ` : ""}
          {check.scope}
        </Notice>
      )}

      <div className="space-y-3 rounded-md bg-white/[0.03] p-3 ring-1 ring-white/10" data-testid="remote-caddy">
        <div className="text-sm font-semibold">Caddy (the HTTPS proxy)</div>
        <p className="text-sm text-netflix-light-gray">
          {view.binary.exists && !view.binary.error
            ? `Installed: Caddy ${view.binary.version}${view.binary.cloudflare ? " with the Cloudflare DNS module" : ""}${view.binary.source ? ` (${view.binary.source === "release" ? "official release, checksum verified" : view.binary.source === "caddyserver.com" ? "official build service; fingerprint recorded at install" : "your own build"})` : ""}.`
            : view.binary.error ?? "Not installed."}
        </p>
        {needsCloudflareBuild && <Notice tone="warn">Automatic certificates through Cloudflare need the Caddy build with the Cloudflare DNS module.</Notice>}
        {!view.config.caddyPath && (
          <div className="flex flex-wrap gap-3">
            <Button variant="secondary" onClick={() => void install("cloudflare")} busy={busy === "install-cloudflare"} disabled={busy !== null}>
              Install Caddy {view.binary.wantedVersion} with Cloudflare DNS
            </Button>
            <Button variant="ghost" onClick={() => void install("standard")} busy={busy === "install-standard"} disabled={busy !== null}>
              Install standard Caddy {view.binary.wantedVersion}
            </Button>
          </div>
        )}
        <p className="text-xs text-netflix-gray">
          The standard build is the official release, accepted only when its SHA-512 matches the published checksum. The Cloudflare build comes from Caddy&apos;s official build
          service, which publishes no checksum: Notflix checks its version and module and records its fingerprint, and refuses to start it if the file changes later.
        </p>
      </div>
    </div>
  );
}
