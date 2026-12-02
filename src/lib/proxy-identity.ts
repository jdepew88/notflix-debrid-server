/**
 * Sign-in through an authentik forward-auth reverse proxy (Traefik → authentik outpost → Notflix).
 *
 * authentik's forward auth adds X-authentik-* headers to every request it lets through, including
 * X-authentik-jwt: a JWT authentik signs for the proxy provider. It is signed with the provider's
 * client secret (HS256; authentik proxy providers always sign this way), or, for providers with a
 * signing certificate, RS256/ES256 (public keys at the provider's JWKS address).
 * Notflix accepts an identity only when ALL hold:
 *   1. authentik sign-in is enabled in server.json (`authentik.enabled`) with a way to check signatures:
 *      `authentik.jwksUrl` (only for providers that sign with a certificate) and/or the client secret in the
 *      encrypted secrets store (authentikJwtSecret);
 *   2. the TCP peer (x-notflix-peer, set by server.mjs from the socket; clients cannot set it) is one
 *      of `authentik.trustedProxies` (loopback by default: Docker Desktop's host.docker.internal);
 *   3. X-authentik-jwt carries a valid signature (HS256 with the secret, RS256/ES256 with the JWKS keys;
 *      "none" and anything else is refused), is not expired, and matches the optional issuer/audience;
 *   4. when `viewerGroups` is set, the user is in one of them.
 * Only claims inside the signed JWT are used. The unsigned X-authentik-username/-groups headers are
 * ignored, so a LAN client (or another container on this host) cannot become someone by sending
 * headers: it would need a JWT signed by authentik. A missing or invalid identity never grants
 * access; the request is then handled like any other (cookie session or sign-in page).
 */
import { createHmac, createPublicKey, timingSafeEqual, verify as verifySignature, type KeyObject } from "crypto";
import { secrets, serverConfig } from "./install/runtime";

export const PEER_HEADER = "x-notflix-peer";
export const JWT_HEADER = "x-authentik-jwt";

export interface ProxyIdentity {
  /** authentik's stable user identifier (`sub`). */
  subject: string;
  username: string;
  email: string | null;
  name: string | null;
  groups: string[];
  /** In `adminGroups` or `adminUsers` (always true for an owner). */
  admin: boolean;
  /** Listed by username, email or user id in `ownerUsers`: acts as the household account's owner. */
  owner: boolean;
  /** JWT expiry, ms since epoch. */
  expiresAt: number;
}

type HeaderSource = { get(name: string): string | null };

/** Allowed clock difference between authentik and this server. */
const LEEWAY_MS = 60_000;
const MIN_SECRET_LENGTH = 16;

export function authentikSecret(): string {
  return secrets().authentikJwtSecret ?? "";
}

/** Enabled and able to check signatures (a JWKS address or a stored secret). */
export function authentikActive(): boolean {
  const cfg = serverConfig().authentik;
  return cfg.enabled && (Boolean(cfg.jwksUrl) || authentikSecret().length >= MIN_SECRET_LENGTH);
}

// --- Peer address ----------------------------------------------------------------------------------

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    n = n * 256 + Number(p);
  }
  return n;
}

function expandIpv6(ip: string): number[] | null {
  const [head, tail, ...rest] = ip.split("::");
  if (rest.length) return null;
  const h = head ? head.split(":") : [];
  const t = tail !== undefined ? (tail ? tail.split(":") : []) : null;
  const groups = t === null ? h : [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

/** Whether `address` (as Node reports a socket's remote address) is inside `cidr`. */
export function addressInCidr(address: string, cidr: string): boolean {
  const addr = address.trim().replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, "$1");
  const [range, bitsText] = cidr.trim().split("/");
  const v4 = ipv4ToInt(addr);
  const r4 = ipv4ToInt(range);
  if (v4 !== null && r4 !== null) {
    const bits = bitsText === undefined ? 32 : Number(bitsText);
    if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
    if (bits === 0) return true;
    const mask = bits === 32 ? 0xffffffff : ~(2 ** (32 - bits) - 1) >>> 0;
    return ((v4 & mask) >>> 0) === ((r4 & mask) >>> 0);
  }
  const a6 = expandIpv6(addr);
  const r6 = expandIpv6(range);
  if (!a6 || !r6) return false;
  let bits = bitsText === undefined ? 128 : Number(bitsText);
  if (!Number.isInteger(bits) || bits < 0 || bits > 128) return false;
  for (let i = 0; i < 8 && bits > 0; i++, bits -= 16) {
    const take = Math.min(16, bits);
    const mask = take === 16 ? 0xffff : (0xffff << (16 - take)) & 0xffff;
    if ((a6[i] & mask) !== (r6[i] & mask)) return false;
  }
  return true;
}

export function peerTrusted(peer: string | null | undefined, trusted: readonly string[]): boolean {
  if (!peer) return false;
  return trusted.some((cidr) => addressInCidr(peer, cidr));
}

// --- JWT -----------------------------------------------------------------------------------------

function decodeJson(part: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function splitJwt(token: string): { header: Record<string, unknown>; parts: string[] } | null {
  if (!token || token.length > 16_384) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return null;
  const header = decodeJson(parts[0]);
  return header ? { header, parts } : null;
}

function timeChecked(payload: Record<string, unknown> | null, now: number): Record<string, unknown> | null {
  if (!payload) return null;
  if (typeof payload.exp !== "number" || payload.exp * 1000 + LEEWAY_MS < now) return null;
  if (typeof payload.nbf === "number" && payload.nbf * 1000 - LEEWAY_MS > now) return null;
  return payload;
}

/** Verifies an HS256 JWT and its time claims. Returns the payload, or null. */
export function verifyHs256Jwt(token: string, secret: string, now = Date.now()): Record<string, unknown> | null {
  const jwt = splitJwt(token);
  if (!jwt || jwt.header.alg !== "HS256" || secret.length < MIN_SECRET_LENGTH) return null;
  const expected = createHmac("sha256", secret).update(`${jwt.parts[0]}.${jwt.parts[1]}`).digest();
  const given = Buffer.from(jwt.parts[2], "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  return timeChecked(decodeJson(jwt.parts[1]), now);
}

/** Verifies an RS256/ES256 JWT with one of the given public keys (by `kid` when the token names one). */
export function verifyAsymmetricJwt(token: string, keys: ReadonlyMap<string, KeyObject>, now = Date.now()): Record<string, unknown> | null {
  const jwt = splitJwt(token);
  if (!jwt || (jwt.header.alg !== "RS256" && jwt.header.alg !== "ES256")) return null;
  const kid = typeof jwt.header.kid === "string" ? jwt.header.kid : null;
  const candidates = kid ? [keys.get(kid)].filter((k): k is KeyObject => Boolean(k)) : [...keys.values()];
  const data = Buffer.from(`${jwt.parts[0]}.${jwt.parts[1]}`);
  const sig = Buffer.from(jwt.parts[2], "base64url");
  const wantType = jwt.header.alg === "RS256" ? "rsa" : "ec";
  for (const key of candidates) {
    if (key.asymmetricKeyType !== wantType) continue;
    try {
      const ok = jwt.header.alg === "RS256"
        ? verifySignature("sha256", data, key, sig)
        : verifySignature("sha256", data, { key, dsaEncoding: "ieee-p1363" }, sig);
      if (ok) return timeChecked(decodeJson(jwt.parts[1]), now);
    } catch {
      /* try the next key */
    }
  }
  return null;
}

// --- JWKS (the provider's public signing keys, from authentik) -------------------------------------

type JwksCache = { url: string; keys: Map<string, KeyObject>; fetchedAt: number; lastAttempt: number };
const JWKS_TTL_MS = 10 * 60_000;
const JWKS_RETRY_MS = 30_000;

export function keysFromJwks(doc: unknown): Map<string, KeyObject> {
  const keys = new Map<string, KeyObject>();
  const list = doc && typeof doc === "object" && Array.isArray((doc as { keys?: unknown }).keys) ? (doc as { keys: unknown[] }).keys : [];
  list.forEach((jwk, i) => {
    if (!jwk || typeof jwk !== "object") return;
    const j = jwk as Record<string, unknown>;
    if ((j.kty !== "RSA" && j.kty !== "EC") || (j.use !== undefined && j.use !== "sig")) return;
    try {
      keys.set(typeof j.kid === "string" ? j.kid : `#${i}`, createPublicKey({ key: j as import("crypto").JsonWebKey, format: "jwk" }));
    } catch {
      /* skip unusable keys */
    }
  });
  return keys;
}

async function jwksKeys(url: string, needKid: string | null): Promise<Map<string, KeyObject>> {
  const g = globalThis as unknown as { __notflixJwks?: JwksCache };
  const now = Date.now();
  const cached = g.__notflixJwks?.url === url ? g.__notflixJwks : undefined;
  const stale = !cached || now - cached.fetchedAt > JWKS_TTL_MS || (needKid !== null && !cached.keys.has(needKid));
  if (cached && (!stale || now - cached.lastAttempt < JWKS_RETRY_MS)) return cached.keys;
  const entry: JwksCache = cached ?? { url, keys: new Map(), fetchedAt: 0, lastAttempt: 0 };
  entry.lastAttempt = now;
  g.__notflixJwks = entry;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { Accept: "application/json" }, cache: "no-store" });
    if (res.ok) {
      entry.keys = keysFromJwks(await res.json());
      entry.fetchedAt = now;
    }
  } catch {
    /* keep the previous keys; a token with an unknown key is refused */
  }
  return entry.keys;
}

// --- Claims → identity ---------------------------------------------------------------------------

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const lower = (v: string) => v.trim().toLowerCase();

/** Turns verified claims into an identity under the configured rules (issuer, audience, groups). */
export function identityFromClaims(claims: Record<string, unknown>, cfg = serverConfig().authentik): ProxyIdentity | null {
  if (cfg.issuer && claims.iss !== cfg.issuer) return null;
  if (cfg.audience) {
    const aud = typeof claims.aud === "string" ? [claims.aud] : strings(claims.aud);
    if (!aud.includes(cfg.audience)) return null;
  }
  const subject = typeof claims.sub === "string" ? claims.sub.trim() : "";
  if (!subject || subject.length > 200) return null;
  const email = typeof claims.email === "string" && claims.email.includes("@") ? claims.email.trim() : null;
  const username =
    (typeof claims.preferred_username === "string" && claims.preferred_username.trim()) ||
    (typeof claims.nickname === "string" && claims.nickname.trim()) ||
    email ||
    subject;
  const groups = strings(claims.groups).map((g) => g.trim()).filter(Boolean).slice(0, 200);
  if (cfg.viewerGroups.length && !groups.some((g) => cfg.viewerGroups.includes(g))) return null;
  const adminUsers = cfg.adminUsers.map(lower);
  const ownerUsers = (cfg.ownerUsers ?? []).map(lower);
  const owner =
    ownerUsers.includes(lower(subject)) ||
    ownerUsers.includes(lower(username)) ||
    (email !== null && ownerUsers.includes(lower(email)));
  const admin =
    owner ||
    groups.some((g) => cfg.adminGroups.includes(g)) ||
    adminUsers.includes(lower(username)) ||
    (email !== null && adminUsers.includes(lower(email)));
  return {
    subject,
    username: username.slice(0, 100),
    email,
    name: typeof claims.name === "string" ? claims.name.trim().slice(0, 100) || null : null,
    groups,
    admin,
    owner,
    expiresAt: (claims.exp as number) * 1000,
  };
}

// --- Per-request check (cached: the same JWT arrives with every request of a page) ------------------

type CacheEntry = { identity: ProxyIdentity | null; until: number; key: string };
const g = globalThis as unknown as { __notflixProxyIdentity?: Map<string, CacheEntry> };
const cache = (g.__notflixProxyIdentity ??= new Map());
const CACHE_MAX = 500;

function configKey(): string {
  const c = serverConfig().authentik;
  const secret = authentikSecret();
  return JSON.stringify([c.enabled, c.issuer, c.audience, c.jwksUrl, c.adminGroups, c.adminUsers, c.ownerUsers, c.viewerGroups, createHmac("sha256", "k").update(secret).digest("hex")]);
}

/**
 * The verified authentik identity of this request, or null (disabled, untrusted peer, missing or
 * invalid JWT, not an approved viewer).
 */
export async function identityFromHeaders(headers: HeaderSource): Promise<ProxyIdentity | null> {
  const cfg = serverConfig().authentik;
  if (!cfg.enabled) return null;
  const token = headers.get(JWT_HEADER);
  if (!token) return null;
  if (!peerTrusted(headers.get(PEER_HEADER), cfg.trustedProxies)) return null;

  const now = Date.now();
  const key = configKey();
  const hit = cache.get(token);
  if (hit && hit.key === key && hit.until > now) return hit.identity && hit.identity.expiresAt + LEEWAY_MS > now ? hit.identity : null;

  const jwt = splitJwt(token);
  let claims: Record<string, unknown> | null = null;
  if (jwt?.header.alg === "HS256") {
    claims = verifyHs256Jwt(token, authentikSecret(), now);
  } else if ((jwt?.header.alg === "RS256" || jwt?.header.alg === "ES256") && cfg.jwksUrl) {
    const kid = typeof jwt.header.kid === "string" ? jwt.header.kid : null;
    claims = verifyAsymmetricJwt(token, await jwksKeys(cfg.jwksUrl, kid), now);
  }
  const identity = claims ? identityFromClaims(claims, cfg) : null;
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(token, { identity, until: now + (identity ? Math.min(60_000, identity.expiresAt - now) : 10_000), key });
  return identity;
}

/** For tests. */
export function clearIdentityCache(): void {
  cache.clear();
  (globalThis as unknown as { __notflixJwks?: JwksCache }).__notflixJwks = undefined;
}
