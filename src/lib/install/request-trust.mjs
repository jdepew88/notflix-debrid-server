// Which request headers the web server may believe, decided once per request in server.mjs before
// Next.js sees it. Everything downstream (the local-only gate, rate limits, Secure cookies,
// authentik's trusted-proxy check) relies on what this leaves behind:
//
//  - x-notflix-peer: the client's address. For a direct connection, the TCP peer. For a request
//    that came through the managed HTTPS proxy, the remote client's address that proxy saw.
//  - x-notflix-via: "remote-https" on requests from the managed proxy, absent otherwise.
//
// A request counts as coming from the managed proxy only when it carries the per-launch proxy key
// (a random value only server.mjs and the Caddy it started know) AND arrives from this computer.
// Anything else that carries the proxy's headers (a stale proxy from an earlier start, a client
// sending them itself) is refused, never treated as a local request.
import crypto from "node:crypto";
import net from "node:net";
import { PROXY_CLIENT_HEADER, PROXY_KEY_HEADER, VIA_HEADER, VIA_REMOTE } from "./remote-access.mjs";

export const PEER_HEADER = "x-notflix-peer";

/** Forwarding headers a client could use to claim another address or scheme. */
export const FORWARDING_HEADERS = /** @type {const} */ (["x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "x-forwarded-port", "forwarded", "x-real-ip", "cf-connecting-ip", "cf-visitor"]);

/** @param {string} a */
export function isLoopback(a = "") {
  return a === "::1" || a.replace(/^::ffff:/i, "").startsWith("127.");
}

/** @param {string} a @param {string} b */
function safeEqual(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * Paths whose methods change server settings or accounts, and first-run setup. Matching works on
 * the decoded, slash-collapsed, lower-cased path so encodings like /api/%63onfig or //api/config
 * cannot slip past it.
 * @param {string} rawUrl
 * @returns {string | null} null when the URL cannot be decoded
 */
export function normalizedPath(rawUrl) {
  let p;
  try {
    p = decodeURIComponent(new URL(rawUrl, "http://notflix.invalid").pathname);
  } catch {
    return null;
  }
  return p.replace(/\\/g, "/").replace(/\/{2,}/g, "/").toLowerCase();
}

const SENSITIVE_PREFIXES = ["/api/auth/", "/api/setup/", "/api/config/", "/api/admin/"];

/**
 * A small fixed-window counter per remote client for sign-in, setup and administration requests
 * (the routes have their own, stricter per-account limits). Media and browsing are not limited.
 */
export function createRemoteLimiter(limit = 120, windowMs = 60_000) {
  /** @type {Map<string, { start: number, count: number }>} */
  const hits = new Map();
  return {
    /** @param {string} client @param {number} [now] */
    hit(client, now = Date.now()) {
      const h = hits.get(client);
      if (!h || now - h.start >= windowMs) {
        hits.set(client, { start: now, count: 1 });
        if (hits.size > 10_000) for (const k of [...hits.keys()].slice(0, 5_000)) hits.delete(k);
        return true;
      }
      h.count++;
      return h.count <= limit;
    },
  };
}

/**
 * @typedef {object} TrustState
 * @property {boolean} allowLan          LAN access on (otherwise direct connections must be local)
 * @property {boolean} reverseProxy      the owner said an external reverse proxy is in front
 * @property {boolean} remoteEnabled     remote access (managed proxy) is on
 * @property {boolean} allowRemoteAdmin  settings may be changed through the managed proxy
 * @property {string} proxyKey           per-launch key the managed proxy sends
 * @property {string} listenHost         address the web server listens on (the proxy dials it)
 * @property {{ hit(client: string): boolean }} limiter
 */

/**
 * Rewrites `headers` in place (the IncomingMessage's headers object) and says whether to go on.
 * @param {{ method?: string, url?: string, headers: Record<string, string | string[] | undefined> }} req
 * @param {string} socketPeer  req.socket.remoteAddress
 * @param {TrustState} state
 * @returns {{ ok: true, remote: boolean } | { ok: false, status: number, message: string }}
 */
export function applyRequestTrust(req, socketPeer, state) {
  const h = req.headers;
  const key = typeof h[PROXY_KEY_HEADER] === "string" ? /** @type {string} */ (h[PROXY_KEY_HEADER]) : null;
  const clientHeader = typeof h[PROXY_CLIENT_HEADER] === "string" ? /** @type {string} */ (h[PROXY_CLIENT_HEADER]).trim() : null;
  const claimsProxy = h[PROXY_KEY_HEADER] !== undefined || h[PROXY_CLIENT_HEADER] !== undefined;
  // Never let a client-supplied value survive.
  delete h[PEER_HEADER];
  delete h[VIA_HEADER];
  delete h[PROXY_KEY_HEADER];
  delete h[PROXY_CLIENT_HEADER];

  const local = isLoopback(socketPeer) || (state.listenHost && socketPeer.replace(/^::ffff:/i, "") === state.listenHost);
  const genuine = claimsProxy && local && key !== null && state.proxyKey.length >= 32 && safeEqual(key, state.proxyKey);

  if (claimsProxy && !genuine) {
    // A proxy from an earlier start, or a client imitating one: never a local request.
    return { ok: false, status: 421, message: "This request came through a proxy Notflix does not recognise." };
  }

  if (genuine) {
    if (!state.remoteEnabled) return { ok: false, status: 503, message: "Remote access is turned off on this Notflix server." };
    if (!clientHeader || net.isIP(clientHeader) === 0) return { ok: false, status: 400, message: "Bad request." };
    for (const name of FORWARDING_HEADERS) delete h[name];
    for (const name of Object.keys(h)) if (name.startsWith("x-authentik-")) delete h[name];
    h[PEER_HEADER] = clientHeader;
    h[VIA_HEADER] = VIA_REMOTE;
    // What the proxy verified: HTTPS, this client, this host. Downstream code may rely on these.
    h["x-forwarded-proto"] = "https";
    h["x-forwarded-for"] = clientHeader;
    if (typeof h.host === "string") h["x-forwarded-host"] = h.host;

    const p = normalizedPath(req.url ?? "/");
    if (p === null) return { ok: false, status: 400, message: "Bad request." };
    if (p === "/setup" || p.startsWith("/setup/") || p.startsWith("/api/setup/")) {
      return { ok: false, status: 403, message: "First-run setup is only available on the server computer or your home network, not through remote access." };
    }
    const method = (req.method ?? "GET").toUpperCase();
    const changes = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
    if (!state.allowRemoteAdmin && changes && (p.startsWith("/api/config/") || p.startsWith("/api/admin/"))) {
      return {
        ok: false,
        status: 403,
        message: "Changing server settings and accounts is turned off for remote access. Do it at home, or allow it in Settings → Remote Access.",
      };
    }
    if (SENSITIVE_PREFIXES.some((s) => p.startsWith(s)) && !state.limiter.hit(clientHeader)) {
      return { ok: false, status: 429, message: "Too many requests. Try again in a minute." };
    }
    return { ok: true, remote: true };
  }

  h[PEER_HEADER] = socketPeer;
  // Forwarding headers are believed only when the owner said a reverse proxy is in front.
  if (!state.reverseProxy) for (const name of FORWARDING_HEADERS) delete h[name];
  if (!state.allowLan && !isLoopback(socketPeer)) {
    return { ok: false, status: 403, message: "This Notflix server only accepts connections from the computer it runs on." };
  }
  return { ok: true, remote: false };
}
