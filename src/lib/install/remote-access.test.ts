import { describe, expect, it } from "vitest";
import {
  DEFAULT_REMOTE_PORT,
  caddyPath,
  defaultRemoteAccess,
  isPrivateHost,
  normalizeRemoteAccess,
  parseRemoteHost,
  remotePlan,
  remoteUrl,
  renderCaddyfile,
} from "./remote-access.mjs";
import { applyRequestTrust, createRemoteLimiter, normalizedPath, PEER_HEADER, type TrustState } from "./request-trust.mjs";
import { defaultServerConfig, normalizeServerConfig } from "./config.mjs";

const ctx = { webPort: 8420, enginePort: 8421, cloudflareToken: true, fileExists: () => true };
const paths = { upstream: "127.0.0.1:8420", storageDir: "C:\\ProgramData\\NotflixDebrid\\proxy\\storage", logFile: "C:\\ProgramData\\NotflixDebrid\\logs\\proxy.log" };

describe("remote access configuration", () => {
  it("is off by default with port 4469 and no host, also in a fresh server config", () => {
    expect(defaultRemoteAccess()).toMatchObject({ enabled: false, port: DEFAULT_REMOTE_PORT, host: "", certMode: "dns-cloudflare", allowRemoteAdmin: false });
    expect(defaultServerConfig("C:\\data").remoteAccess.enabled).toBe(false);
    // Existing installations (no remoteAccess section) upgrade to the same defaults.
    expect(normalizeServerConfig({ server: { port: 8420 } }, "C:\\data").remoteAccess).toEqual(defaultRemoteAccess());
  });

  it("parses names and addresses, and refuses URLs, ports, paths and zones", () => {
    expect(parseRemoteHost("Notflix.Example.com")).toEqual({ host: "notflix.example.com", kind: "dns" });
    expect(parseRemoteHost("notflix.example.com.")).toEqual({ host: "notflix.example.com", kind: "dns" });
    expect(parseRemoteHost("203.0.113.10")).toEqual({ host: "203.0.113.10", kind: "ipv4" });
    expect(parseRemoteHost("[2001:db8::10]")).toEqual({ host: "2001:db8::10", kind: "ipv6" });
    for (const bad of ["https://notflix.example.com", "notflix.example.com:4469", "example.com/path", "fe80::1%eth0", "999.1.1.1", "single", "a b.com", "", "notflix.example.com\n}"]) {
      expect(parseRemoteHost(bad), bad).toBeNull();
    }
  });

  it("knows which hosts can never get a public certificate", () => {
    for (const h of ["10.10.0.11", "192.168.1.100", "172.20.0.5", "127.0.0.1", "100.64.0.7", "fd00::1", "media-pc.local", "nas.home.arpa"]) expect(isPrivateHost(h), h).toBe(true);
    for (const h of ["203.0.113.10", "notflix.example.com", "2001:db8::10"]) expect(isPrivateHost(h), h).toBe(false);
  });

  it("builds the client URL with brackets for IPv6 and without :443", () => {
    expect(remoteUrl({ host: "notflix.example.com", port: 4469 })).toBe("https://notflix.example.com:4469");
    expect(remoteUrl({ host: "2001:db8::10", port: 4469 })).toBe("https://[2001:db8::10]:4469");
    expect(remoteUrl({ host: "notflix.example.com", port: 443 })).toBe("https://notflix.example.com");
    expect(remoteUrl({ host: "", port: 4469 })).toBeNull();
  });

  it("drops malformed and injection-shaped values from a hand-edited file", () => {
    const ra = normalizeRemoteAccess({
      enabled: "yes",
      port: 70000,
      host: 'evil.com {\n respond "x"',
      certMode: "trust-all",
      acmeEmail: "a@b.c\nadmin on",
      certFile: 'C:\\certs\\a.pem" }',
      keyFile: "relative.pem",
      caddyPath: "C:\\{env.X}\\caddy.exe",
      bindAddress: "0.0.0.0; rm",
    });
    expect(ra).toEqual(defaultRemoteAccess());
    expect(caddyPath("C:\\Certs\\full chain.pem")).toBe("C:/Certs/full chain.pem");
    expect(caddyPath("C:\\Certs\\{x}.pem")).toBeNull();
  });
});

describe("remote access plan (what blocks the listener)", () => {
  const base = { ...defaultRemoteAccess(), enabled: true };

  it("never claims DNS-01 can issue a certificate for an IP address", () => {
    const plan = remotePlan({ ...base, host: "203.0.113.10", certMode: "dns-cloudflare" }, ctx);
    expect(plan.problems.join(" ")).toMatch(/only issued for DNS names, never for an IP address/);
    expect(plan.trusted).toBe(false);
  });

  it("requires a Cloudflare token and a public name for automatic certificates", () => {
    expect(remotePlan({ ...base, host: "notflix.example.com" }, { ...ctx, cloudflareToken: false }).problems.join(" ")).toMatch(/Cloudflare API token/);
    expect(remotePlan({ ...base, host: "media-pc.local" }, ctx).problems.join(" ")).toMatch(/private name/);
    expect(remotePlan({ ...base, host: "notflix.example.com" }, ctx)).toEqual({ problems: [], warnings: [], trusted: true });
  });

  it("accepts an externally issued certificate for a public IP", () => {
    const plan = remotePlan({ ...base, host: "203.0.113.10", certMode: "files", certFile: "C:\\c.pem", keyFile: "C:\\k.pem" }, ctx);
    expect(plan.problems).toEqual([]);
    expect(remotePlan({ ...base, host: "203.0.113.10", certMode: "files", certFile: "C:\\c.pem", keyFile: "C:\\k.pem" }, { ...ctx, fileExists: () => false }).problems).toHaveLength(2);
  });

  it("flags the internal CA and staging as untrusted, and refuses the web or engine port", () => {
    const internal = remotePlan({ ...base, host: "notflix.example.com", certMode: "internal" }, ctx);
    expect(internal.trusted).toBe(false);
    expect(internal.warnings.join(" ")).toMatch(/never skip certificate checks/);
    expect(remotePlan({ ...base, host: "notflix.example.com", acmeStaging: true }, ctx).trusted).toBe(false);
    expect(remotePlan({ ...base, host: "notflix.example.com", port: 8420 }, ctx).problems.join(" ")).toMatch(/web server's own port/);
    expect(remotePlan({ ...base, host: "notflix.example.com", port: 8421 }, ctx).problems.join(" ")).toMatch(/media engine's port/);
  });
});

describe("generated Caddyfile", () => {
  const ra = normalizeRemoteAccess({ enabled: true, host: "notflix.example.com", port: 4469, certMode: "dns-cloudflare", acmeEmail: "admin@example.com" });
  const text = renderCaddyfile(ra, paths);

  it("disables the admin API and port 80, and serves only the configured name", () => {
    expect(text).toContain("\tadmin off");
    expect(text).toContain("auto_https disable_redirects");
    expect(text).toContain("https://notflix.example.com:4469 {");
    expect(text).not.toMatch(/:80\b|http:\/\/[^1]/);
  });

  it("proxies only to the web server, streaming, with the proxy key from the environment", () => {
    expect(text.match(/reverse_proxy /g)).toHaveLength(1);
    expect(text).toContain("reverse_proxy 127.0.0.1:8420 {");
    expect(text).not.toContain("8421");
    expect(text).toContain("flush_interval -1");
    expect(text).toContain("header_up x-notflix-proxy-key {env.NOTFLIX_PROXY_KEY}");
    expect(text).toContain("header_up x-notflix-client-ip {remote_host}");
    expect(text).toContain("header_up -X-Authentik-*");
    expect(text).toContain("dns cloudflare {env.NOTFLIX_CLOUDFLARE_API_TOKEN}");
  });

  it("contains no secret values and uses forward slashes in paths", () => {
    expect(text).toContain('storage file_system "C:/ProgramData/NotflixDebrid/proxy/storage"');
    expect(text).not.toMatch(/token\s+[A-Za-z0-9_-]{20,}/i);
  });

  it("uses certificate files or the internal CA as configured, HSTS only when trusted", () => {
    const files = renderCaddyfile(normalizeRemoteAccess({ enabled: true, host: "203.0.113.10", certMode: "files", certFile: "D:\\certs\\fullchain.pem", keyFile: "D:\\certs\\key.pem" }), paths);
    expect(files).toContain('tls "D:/certs/fullchain.pem" "D:/certs/key.pem"');
    expect(files).toContain("https://203.0.113.10:4469 {");
    expect(files).toContain("Strict-Transport-Security");
    const internal = renderCaddyfile(normalizeRemoteAccess({ enabled: true, host: "2001:db8::10", certMode: "internal" }), paths);
    expect(internal).toContain("https://[2001:db8::10]:4469 {");
    expect(internal).toContain("tls internal");
    expect(internal).not.toContain("Strict-Transport-Security");
  });

  it("refuses unsafe upstreams and paths", () => {
    expect(() => renderCaddyfile(ra, { ...paths, upstream: "evil.example:80" })).toThrow();
    expect(() => renderCaddyfile(ra, { ...paths, storageDir: "C:\\a\"b" })).toThrow();
  });
});

describe("request trust (server.mjs)", () => {
  const KEY = "k".repeat(43);
  const state = (patch: Partial<TrustState> = {}): TrustState => ({
    allowLan: false,
    reverseProxy: false,
    remoteEnabled: true,
    allowRemoteAdmin: false,
    proxyKey: KEY,
    listenHost: "",
    limiter: createRemoteLimiter(),
    ...patch,
  });
  const req = (headers: Record<string, string>, url = "/api/catalog", method = "GET") => ({ url, method, headers: { host: "notflix.example.com:4469", ...headers } as Record<string, string | string[] | undefined> });
  const proxied = (extra: Record<string, string> = {}, url?: string, method?: string) => req({ "x-notflix-proxy-key": KEY, "x-notflix-client-ip": "198.51.100.7", ...extra }, url, method);

  it("believes the managed proxy only with the right key from this computer", () => {
    const r = proxied({ "x-forwarded-for": "1.2.3.4", "x-authentik-username": "owner", "x-authentik-jwt": "forged" });
    expect(applyRequestTrust(r, "127.0.0.1", state())).toEqual({ ok: true, remote: true });
    expect(r.headers[PEER_HEADER]).toBe("198.51.100.7");
    expect(r.headers["x-notflix-via"]).toBe("remote-https");
    expect(r.headers["x-forwarded-proto"]).toBe("https");
    expect(r.headers["x-forwarded-for"]).toBe("198.51.100.7");
    expect(r.headers["x-notflix-proxy-key"]).toBeUndefined();
    expect(r.headers["x-authentik-username"]).toBeUndefined();
    expect(r.headers["x-authentik-jwt"]).toBeUndefined();
  });

  it("refuses anything that imitates the proxy instead of treating it as local", () => {
    expect(applyRequestTrust(proxied({ "x-notflix-proxy-key": "wrong" }), "127.0.0.1", state())).toMatchObject({ ok: false, status: 421 });
    // A stale proxy from an earlier start carries an old key.
    expect(applyRequestTrust(proxied({ "x-notflix-proxy-key": "o".repeat(43) }), "127.0.0.1", state())).toMatchObject({ ok: false, status: 421 });
    // The right key from another computer (a LAN client that learned it) is not the proxy.
    expect(applyRequestTrust(proxied(), "10.0.0.5", state({ allowLan: true }))).toMatchObject({ ok: false, status: 421 });
    expect(applyRequestTrust(req({ "x-notflix-client-ip": "127.0.0.1" }), "127.0.0.1", state())).toMatchObject({ ok: false, status: 421 });
    expect(applyRequestTrust(proxied({ "x-notflix-client-ip": "not-an-ip" }), "127.0.0.1", state())).toMatchObject({ ok: false, status: 400 });
    expect(applyRequestTrust(proxied(), "127.0.0.1", state({ remoteEnabled: false }))).toMatchObject({ ok: false, status: 503 });
  });

  it("strips forwarding headers and a client-supplied peer/via on direct requests", () => {
    const r = req({ "x-forwarded-proto": "https", "x-forwarded-for": "1.2.3.4", "x-notflix-peer": "127.0.0.1", "x-notflix-via": "remote-https" });
    expect(applyRequestTrust(r, "127.0.0.1", state())).toEqual({ ok: true, remote: false });
    expect(r.headers[PEER_HEADER]).toBe("127.0.0.1");
    expect(r.headers["x-notflix-via"]).toBeUndefined();
    expect(r.headers["x-forwarded-proto"]).toBeUndefined();
    // With an external reverse proxy configured, its forwarding headers are kept.
    const behind = req({ "x-forwarded-proto": "https" });
    applyRequestTrust(behind, "127.0.0.1", state({ reverseProxy: true }));
    expect(behind.headers["x-forwarded-proto"]).toBe("https");
  });

  it("keeps the local-only rule for direct connections", () => {
    expect(applyRequestTrust(req({}), "192.168.1.50", state())).toMatchObject({ ok: false, status: 403 });
    expect(applyRequestTrust(req({}), "192.168.1.50", state({ allowLan: true }))).toEqual({ ok: true, remote: false });
  });

  it("never offers first-run setup remotely, however the path is spelled", () => {
    for (const url of ["/setup", "/api/setup/unlock", "//api//setup/owner", "/api/%73etup/unlock", "/API/SETUP/status", "/x/../api/setup/owner"]) {
      expect(applyRequestTrust(proxied({}, url, "POST"), "127.0.0.1", state()), url).toMatchObject({ ok: false, status: 403 });
    }
  });

  it("allows reading but not changing settings remotely unless the owner allowed it", () => {
    expect(applyRequestTrust(proxied({}, "/api/config/server", "GET"), "127.0.0.1", state())).toEqual({ ok: true, remote: true });
    expect(applyRequestTrust(proxied({}, "/api/config/server", "PUT"), "127.0.0.1", state())).toMatchObject({ ok: false, status: 403 });
    expect(applyRequestTrust(proxied({}, "/api/%63onfig/debrid", "PUT"), "127.0.0.1", state())).toMatchObject({ ok: false, status: 403 });
    expect(applyRequestTrust(proxied({}, "/api/admin/users", "POST"), "127.0.0.1", state())).toMatchObject({ ok: false, status: 403 });
    expect(applyRequestTrust(proxied({}, "/api/config/server", "PUT"), "127.0.0.1", state({ allowRemoteAdmin: true }))).toEqual({ ok: true, remote: true });
    // Ordinary use is unaffected.
    expect(applyRequestTrust(proxied({}, "/api/user/state", "PUT"), "127.0.0.1", state())).toEqual({ ok: true, remote: true });
  });

  it("rate-limits sign-in requests per remote client without touching playback", () => {
    const s = state({ limiter: createRemoteLimiter(3, 60_000) });
    for (let i = 0; i < 3; i++) expect(applyRequestTrust(proxied({}, "/api/auth/login", "POST"), "127.0.0.1", s).ok).toBe(true);
    expect(applyRequestTrust(proxied({}, "/api/auth/login", "POST"), "127.0.0.1", s)).toMatchObject({ ok: false, status: 429 });
    for (let i = 0; i < 20; i++) expect(applyRequestTrust(proxied({}, "/api/playback/abc/segments/1/seg-1.m4s"), "127.0.0.1", s).ok).toBe(true);
    // Another client has its own budget.
    expect(applyRequestTrust(proxied({ "x-notflix-client-ip": "203.0.113.99" }, "/api/auth/login", "POST"), "127.0.0.1", s).ok).toBe(true);
  });

  it("normalizes paths for matching", () => {
    expect(normalizedPath("/API//Config/./server?x=1")).toBe("/api/config/server");
    expect(normalizedPath("/%E0%A4%A")).toBeNull();
  });
});
