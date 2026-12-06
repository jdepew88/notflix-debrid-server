// Remote access: an HTTPS listener in front of the web server, provided by a managed Caddy process
// (see proxy-supervisor.mjs and docs/REMOTE-ACCESS.md).
//
//   remote client ──HTTPS :4469──▶ Caddy (TLS, certificates) ──HTTP 127.0.0.1:<web port>──▶ server.mjs
//
// Only the web application is ever proxied; the media engine stays on 127.0.0.1 and is reached by
// the web server alone. Plain ESM with JSDoc so server.mjs, the CLI and the Next.js app share it.
//
// This module is pure (no processes, no network): configuration, validation and the generated
// Caddyfile. Every value written into the Caddyfile is validated against a strict pattern first,
// and secrets never appear in it: Caddy reads them from its environment ({env.*} placeholders).
import net from "node:net";
import path from "node:path";

export const DEFAULT_REMOTE_PORT = 4469;

/** How the listener gets its certificate. */
export const CERT_MODES = /** @type {const} */ (["dns-cloudflare", "files", "internal"]);

/** Caddy version Notflix installs and tests against. */
export const CADDY_VERSION = "2.11.9";

/**
 * SHA-512 of the official release archives, copied from the release's signed
 * caddy_<version>_checksums.txt (github.com/caddyserver/caddy/releases). An archive whose hash
 * differs is refused.
 */
export const CADDY_RELEASE_SHA512 = /** @type {const} */ ({
  amd64: "98753d5d42650383d00619ac70917a217141f9e92314185bf6c1b8b439cfcfdf8393da0ebb4675c8cb3b23d29a19aabe99dc5aca64fa1bfc3a1ba22509b06871",
  arm64: "db5993910787c83ddb4b42b39c01d987b929f25bbf3b9a497090f2722ec96d140203c17ae8bbaceef2528195c31ebe8a52e043d25448e453b8e98153670eb9c8",
});

/** Module a Caddy build needs for automatic certificates through Cloudflare DNS (DNS-01). */
export const CLOUDFLARE_DNS_MODULE = "dns.providers.cloudflare";

/** Environment variables Caddy reads its secrets from (never written to the Caddyfile). */
export const ENV_PROXY_KEY = "NOTFLIX_PROXY_KEY";
export const ENV_CLOUDFLARE_TOKEN = "NOTFLIX_CLOUDFLARE_API_TOKEN";

/** Header the managed proxy adds so the web server can tell its requests from local ones. */
export const PROXY_KEY_HEADER = "x-notflix-proxy-key";
/** Header with the remote client's address, set by the managed proxy from the TCP connection. */
export const PROXY_CLIENT_HEADER = "x-notflix-client-ip";
/** Set by server.mjs (never by a client) on requests that arrived through the managed proxy. */
export const VIA_HEADER = "x-notflix-via";
export const VIA_REMOTE = "remote-https";

/** Largest request body the remote listener accepts (avatars are the biggest uploads). */
export const MAX_REMOTE_BODY = "25MB";

/**
 * @typedef {object} RemoteAccessConfig
 * @property {boolean} enabled          run the HTTPS listener
 * @property {number} port              TCP port it listens on (all interfaces unless bindAddress)
 * @property {string} host              DNS name (notflix.example.com) or IP address clients use
 * @property {string} bindAddress       "" = all interfaces, else one local IPv4/IPv6 address
 * @property {"dns-cloudflare" | "files" | "internal"} certMode
 * @property {string} acmeEmail         optional contact for the certificate authority
 * @property {boolean} acmeStaging      use Let's Encrypt's staging CA (test certificates)
 * @property {string} certFile          certMode "files": PEM certificate (chain) path
 * @property {string} keyFile           certMode "files": PEM private key path
 * @property {string} caddyPath         "" = the managed binary in <data>\proxy\bin; else a full path
 * @property {boolean} allowRemoteAdmin  allow changing server settings through the remote listener
 */

/** @returns {RemoteAccessConfig} */
export function defaultRemoteAccess() {
  return {
    enabled: false,
    port: DEFAULT_REMOTE_PORT,
    host: "",
    bindAddress: "",
    certMode: "dns-cloudflare",
    acmeEmail: "",
    acmeStaging: false,
    certFile: "",
    keyFile: "",
    caddyPath: "",
    allowRemoteAdmin: false,
  };
}

const LABEL = "[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?";
const FQDN_RE = new RegExp(`^(?=.{1,253}$)${LABEL}(\\.${LABEL})+$`);
const EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

/**
 * The host as clients type it, normalized: lowercase name, IPv4, or IPv6 without brackets.
 * Returns null when it is none of those (a URL, a port, a path, spaces, a zone index…).
 * @param {unknown} raw
 * @returns {{ host: string, kind: "dns" | "ipv4" | "ipv6" } | null}
 */
export function parseRemoteHost(raw) {
  if (typeof raw !== "string") return null;
  let h = raw.trim().toLowerCase();
  if (!h) return null;
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (net.isIPv4(h)) return { host: h, kind: "ipv4" };
  if (net.isIPv6(h) && !h.includes("%")) return { host: h, kind: "ipv6" };
  if (h.endsWith(".")) h = h.slice(0, -1);
  if (FQDN_RE.test(h) && !/^[0-9.]+$/.test(h)) return { host: h, kind: "dns" };
  return null;
}

/** @param {string} host @returns {boolean} */
export function isIpHost(host) {
  return net.isIP(host) !== 0;
}

/**
 * Addresses that cannot get a publicly trusted certificate: private, loopback, link-local, CGNAT
 * (also used by many VPNs), unique-local IPv6, and names under .local / .lan / .home.arpa / .internal.
 * @param {string} host
 */
export function isPrivateHost(host) {
  if (net.isIPv4(host)) {
    const [a, b] = host.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIPv6(host)) {
    const h = host.toLowerCase();
    return h === "::1" || h === "::" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80") || h.startsWith("::ffff:");
  }
  return /\.(local|lan|home\.arpa|internal|localdomain)$/.test(host);
}

/** @param {unknown} v @returns {v is number} */
export function validRemotePort(v) {
  return Number.isInteger(v) && /** @type {number} */ (v) >= 1 && /** @type {number} */ (v) <= 65535;
}

/**
 * A path that is safe to put into a Caddyfile token: absolute, no quotes, braces (placeholders),
 * newlines or control characters. Returned with forward slashes (Windows accepts them).
 * @param {unknown} p
 * @returns {string | null}
 */
export function caddyPath(p) {
  if (typeof p !== "string" || !p.trim()) return null;
  const full = p.trim();
  if (!path.isAbsolute(full) && !path.win32.isAbsolute(full)) return null;
  if (/["{}`\r\n\t\0]/.test(full) || /[\u0000-\u001f]/.test(full)) return null;
  return full.replace(/\\/g, "/");
}

/**
 * Fills defaults and drops anything malformed, so a hand-edited file cannot crash startup or
 * inject directives into the generated Caddyfile.
 * @param {any} raw
 * @returns {RemoteAccessConfig}
 */
export function normalizeRemoteAccess(raw) {
  const d = defaultRemoteAccess();
  const r = raw && typeof raw === "object" ? raw : {};
  const bool = (/** @type {unknown} */ v, /** @type {boolean} */ f) => (typeof v === "boolean" ? v : f);
  const host = parseRemoteHost(r.host)?.host ?? "";
  const bind = typeof r.bindAddress === "string" && (net.isIPv4(r.bindAddress.trim()) || net.isIPv6(r.bindAddress.trim())) ? r.bindAddress.trim() : "";
  return {
    enabled: bool(r.enabled, d.enabled),
    port: validRemotePort(r.port) ? r.port : d.port,
    host,
    bindAddress: bind,
    certMode: CERT_MODES.includes(r.certMode) ? r.certMode : d.certMode,
    acmeEmail: typeof r.acmeEmail === "string" && EMAIL_RE.test(r.acmeEmail.trim()) ? r.acmeEmail.trim() : "",
    acmeStaging: bool(r.acmeStaging, d.acmeStaging),
    certFile: caddyPath(r.certFile) ? String(r.certFile).trim() : "",
    keyFile: caddyPath(r.keyFile) ? String(r.keyFile).trim() : "",
    caddyPath: caddyPath(r.caddyPath) ? String(r.caddyPath).trim() : "",
    allowRemoteAdmin: bool(r.allowRemoteAdmin, d.allowRemoteAdmin),
  };
}

/** @param {unknown} v */
export function validAcmeEmail(v) {
  return typeof v === "string" && (v.trim() === "" || EMAIL_RE.test(v.trim()));
}

/**
 * The address clients enter: https://host[:port] (port omitted for 443, IPv6 in brackets).
 * @param {{ host: string, port: number }} ra
 * @returns {string | null}
 */
export function remoteUrl(ra) {
  if (!ra.host) return null;
  const h = net.isIPv6(ra.host) ? `[${ra.host}]` : ra.host;
  return `https://${h}${ra.port === 443 ? "" : `:${ra.port}`}`;
}

/**
 * What stands between this configuration and a listener clients can verify. `problems` block the
 * listener from starting; `warnings` do not (for example a test certificate).
 * @param {RemoteAccessConfig} ra
 * @param {{ webPort: number, enginePort: number, cloudflareToken: boolean, fileExists?: (p: string) => boolean }} ctx
 * @returns {{ problems: string[], warnings: string[], trusted: boolean }}
 */
export function remotePlan(ra, ctx) {
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const warnings = [];
  const exists = ctx.fileExists ?? (() => true);
  if (!ra.host) problems.push("Enter the DNS name (for example notflix.example.com) or IP address clients will use.");
  if (ra.port === ctx.webPort) problems.push(`Port ${ra.port} is the web server's own port. Pick another one for HTTPS (for example ${DEFAULT_REMOTE_PORT}).`);
  if (ra.port === ctx.enginePort) problems.push(`Port ${ra.port} is the media engine's port. Pick another one for HTTPS.`);
  let trusted = false;
  if (ra.host) {
    const ip = isIpHost(ra.host);
    if (ra.certMode === "dns-cloudflare") {
      if (ip) {
        problems.push(
          "Automatic certificates through DNS (DNS-01) are only issued for DNS names, never for an IP address. Use a DNS name that points to your public IP, or provide a certificate that is valid for the IP address yourself."
        );
      } else if (isPrivateHost(ra.host)) {
        problems.push(`${ra.host} is a private name; public certificate authorities cannot issue a certificate for it. Use a name in a public DNS zone you control.`);
      }
      if (!ctx.cloudflareToken) problems.push("Save a Cloudflare API token (Zone → DNS → Edit for the zone of this name) to get certificates automatically.");
      trusted = problems.length === 0;
    } else if (ra.certMode === "files") {
      if (!ra.certFile || !ra.keyFile) problems.push("Enter the full paths of the certificate (PEM, with its chain) and private key files.");
      else {
        if (!exists(ra.certFile)) problems.push(`The certificate file ${ra.certFile} does not exist.`);
        if (!exists(ra.keyFile)) problems.push(`The private key file ${ra.keyFile} does not exist.`);
      }
      // Whether the certificate is valid and trusted is checked on the running listener.
      trusted = problems.length === 0;
    } else if (ra.certMode === "internal") {
      warnings.push(
        "Test certificate: Caddy signs it with its own local authority, which no browser, phone or TV trusts. Clients will refuse the connection (they never skip certificate checks). Use it only to test the listener."
      );
    }
    if (ip && ra.certMode !== "internal" && isPrivateHost(ra.host)) {
      warnings.push(`${ra.host} is a private address: devices outside your network cannot reach it. Use your public IP address or DNS name for remote access.`);
    }
  }
  if (ra.acmeStaging && ra.certMode === "dns-cloudflare") {
    warnings.push("Let's Encrypt staging is on: certificates are for testing and are not trusted by clients.");
    trusted = false;
  }
  return { problems, warnings, trusted };
}

/** @param {string} s @returns {string} a Caddyfile token in double quotes (the value is pre-validated) */
function q(s) {
  return `"${s}"`;
}

/**
 * The Caddyfile for the managed proxy. All inputs must come from normalizeRemoteAccess /
 * validated paths; this function re-checks the ones it embeds and throws on anything unexpected.
 *
 * Choices (see docs/REMOTE-ACCESS.md):
 *  - admin off: no administration endpoint at all (configuration changes restart Caddy);
 *  - no port 80 listener and no HTTP→HTTPS redirect server (auto_https disable_redirects);
 *  - only the configured name/address is served (other SNI names get no certificate);
 *  - every request goes to the web server alone, with the per-launch proxy key and the client's
 *    real address; X-Forwarded-* from the client are not trusted (Caddy replaces them) and any
 *    X-authentik-* headers a client sends are removed;
 *  - responses are streamed (flush_interval -1): video is never buffered; ranges, long requests and
 *    WebSockets pass through unchanged.
 * @param {RemoteAccessConfig} ra
 * @param {{ upstream: string, storageDir: string, logFile: string }} opts
 */
export function renderCaddyfile(ra, opts) {
  const parsed = parseRemoteHost(ra.host);
  if (!parsed) throw new Error("remote access has no valid host");
  if (!validRemotePort(ra.port)) throw new Error("invalid remote port");
  if (!/^(127\.0\.0\.1|\[::1\]|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]+\]):\d{1,5}$/i.test(opts.upstream)) throw new Error("invalid upstream");
  const storage = caddyPath(opts.storageDir);
  const logFile = caddyPath(opts.logFile);
  if (!storage || !logFile) throw new Error("invalid proxy paths");
  const site = remoteUrl({ host: parsed.host, port: ra.port });

  const global = [
    "\tadmin off",
    "\tpersist_config off",
    "\tauto_https disable_redirects",
    "\tskip_install_trust",
    `\tstorage file_system ${q(storage)}`,
  ];
  if (ra.certMode === "dns-cloudflare") {
    if (ra.acmeEmail) {
      if (!EMAIL_RE.test(ra.acmeEmail)) throw new Error("invalid ACME email");
      global.push(`\temail ${ra.acmeEmail}`);
    }
    if (ra.acmeStaging) global.push("\tacme_ca https://acme-staging-v02.api.letsencrypt.org/directory");
  }
  global.push(
    "\tlog {",
    `\t\toutput file ${q(logFile)} {`,
    "\t\t\troll_size 10MiB",
    "\t\t\troll_keep 5",
    "\t\t}",
    "\t\tformat json",
    "\t\tlevel INFO",
    "\t}",
    "\tservers {",
    "\t\tprotocols h1 h2",
    "\t\ttimeouts {",
    "\t\t\tread_header 15s",
    "\t\t\tidle 5m",
    "\t\t}",
    "\t}"
  );

  /** @type {string[]} */
  const tls = [];
  if (ra.certMode === "dns-cloudflare") {
    tls.push("\ttls {", `\t\tdns cloudflare {env.${ENV_CLOUDFLARE_TOKEN}}`, "\t\tresolvers 1.1.1.1 1.0.0.1", "\t}");
  } else if (ra.certMode === "files") {
    const cert = caddyPath(ra.certFile);
    const key = caddyPath(ra.keyFile);
    if (!cert || !key) throw new Error("invalid certificate paths");
    tls.push(`\ttls ${q(cert)} ${q(key)}`);
  } else {
    tls.push("\ttls internal");
  }

  const bind = ra.bindAddress && net.isIP(ra.bindAddress) ? [`\tbind ${ra.bindAddress}`] : [];
  // HSTS only where clients can actually verify the certificate.
  const hsts = ra.certMode === "internal" || ra.acmeStaging ? [] : ['\t\tStrict-Transport-Security "max-age=31536000"'];

  const lines = [
    "# Generated by Notflix (src/lib/install/remote-access.mjs). Changes here are overwritten:",
    "# use Settings > Remote Access. Secrets are read from the environment, never stored here.",
    "{",
    ...global,
    "}",
    "",
    `${site} {`,
    ...bind,
    ...tls,
    "\theader {",
    ...hsts,
    "\t\tX-Content-Type-Options nosniff",
    "\t\tReferrer-Policy same-origin",
    "\t\t-Server",
    "\t}",
    "\trequest_body {",
    `\t\tmax_size ${MAX_REMOTE_BODY}`,
    "\t}",
    `\treverse_proxy ${opts.upstream} {`,
    `\t\theader_up ${PROXY_KEY_HEADER} {env.${ENV_PROXY_KEY}}`,
    `\t\theader_up ${PROXY_CLIENT_HEADER} {remote_host}`,
    `\t\theader_up -X-Authentik-*`,
    `\t\theader_up -${VIA_HEADER}`,
    "\t\tflush_interval -1",
    "\t\ttransport http {",
    "\t\t\tdial_timeout 5s",
    "\t\t}",
    "\t}",
    "}",
    "",
  ];
  return lines.join("\n");
}
