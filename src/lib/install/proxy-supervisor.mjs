// The managed HTTPS proxy (Caddy): installing and verifying the binary, running it next to the web
// server, and reporting what it is doing. server.mjs owns the process; the CLI and the Settings
// page install the binary and read the status file (<data>/run/proxy-status.json).
//
// Nothing here ever disables certificate verification for clients. The listener check below reads
// the certificate the listener presents in order to *report* whether clients will trust it.
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { execFile, execFileSync, spawn } from "node:child_process";
import { installPaths } from "./paths.mjs";
import { readJson, writeFileAtomic, writeJsonAtomic } from "./store.mjs";
import {
  CADDY_RELEASE_SHA512,
  CADDY_VERSION,
  CLOUDFLARE_DNS_MODULE,
  ENV_CLOUDFLARE_TOKEN,
  ENV_PROXY_KEY,
  isIpHost,
  remotePlan,
  remoteUrl,
  renderCaddyfile,
} from "./remote-access.mjs";

/** @param {string} dataDir */
export function proxyPaths(dataDir) {
  const p = installPaths(dataDir);
  const dir = path.join(p.dataDir, "proxy");
  const exe = process.platform === "win32" ? "caddy.exe" : "caddy";
  return {
    dir,
    binDir: path.join(dir, "bin"),
    managedBinary: path.join(dir, "bin", exe),
    manifestFile: path.join(dir, "bin", "caddy.json"),
    caddyfile: path.join(dir, "Caddyfile"),
    storageDir: path.join(dir, "storage"),
    homeDir: path.join(dir, "home"),
    logFile: path.join(p.logsDir, "proxy.log"),
    consoleLog: path.join(p.logsDir, "proxy-console.log"),
    statusFile: path.join(p.runDir, "proxy-status.json"),
    pidFile: path.join(p.runDir, "proxy.pid"),
  };
}

// ---------------------------------------------------------------------------------------------
// Binary: install, verify

/**
 * @typedef {object} CaddyBinaryInfo
 * @property {string} path
 * @property {boolean} managed          installed by Notflix into <data>\proxy\bin
 * @property {boolean} exists
 * @property {string | null} version   e.g. "v2.11.9"
 * @property {boolean} cloudflare      has the Cloudflare DNS module
 * @property {string | null} sha256
 * @property {string | null} source    "release" | "caddyserver.com" | "custom"
 * @property {string | null} error     why it cannot be used
 */

function sha256File(/** @type {string} */ file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** @param {string} bin @param {string[]} args @returns {Promise<string>} */
function runCaddy(bin, args, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stderr: String(stderr) }));
      else resolve(String(stdout));
    });
  });
}

/** Cached by path + size + mtime so the status page does not run caddy.exe on every request. */
const binaryCache = new Map();

/**
 * Checks the Caddy binary the configuration points at (or the managed one): that it runs, its
 * version, whether it has the Cloudflare DNS module, and, for a managed binary, that it is still
 * byte-for-byte the one that was installed and verified (caddy.json).
 * @param {string} dataDir
 * @param {{ caddyPath?: string }} ra
 * @returns {Promise<CaddyBinaryInfo>}
 */
export async function inspectCaddy(dataDir, ra) {
  const pp = proxyPaths(dataDir);
  const managed = !ra.caddyPath;
  const bin = ra.caddyPath || pp.managedBinary;
  /** @type {CaddyBinaryInfo} */
  const info = { path: bin, managed, exists: false, version: null, cloudflare: false, sha256: null, source: managed ? null : "custom", error: null };
  let stat;
  try {
    stat = fs.statSync(bin);
  } catch {
    info.error = managed
      ? "Caddy is not installed yet. Install it from Settings → Remote Access, or run: scripts\\notflix.ps1 proxy-install"
      : `No Caddy program at ${bin}.`;
    return info;
  }
  info.exists = true;
  const key = `${bin}|${stat.size}|${stat.mtimeMs}`;
  const cached = binaryCache.get(key);
  if (cached) return { ...cached };
  try {
    info.sha256 = sha256File(bin);
    if (managed) {
      const manifest = readJson(pp.manifestFile, /** @type {any} */ (null));
      if (!manifest || manifest.sha256 !== info.sha256) {
        info.error = "The installed Caddy program does not match the one Notflix verified when installing it. Install it again from Settings → Remote Access.";
        binaryCache.set(key, info);
        return { ...info };
      }
      info.source = manifest.source ?? null;
    }
    const version = (await runCaddy(bin, ["version"])).trim();
    info.version = /^v\d+\.\d+\.\d+/.exec(version)?.[0] ?? (version.split(/\s+/)[0] || null);
    const modules = await runCaddy(bin, ["list-modules"]);
    info.cloudflare = modules.split(/\r?\n/).some((l) => l.trim() === CLOUDFLARE_DNS_MODULE);
    if (!info.version || !/^v2\.(\d+)\./.test(info.version) || Number(/^v2\.(\d+)/.exec(info.version)?.[1]) < 8) {
      info.error = `Caddy ${info.version ?? "(unknown version)"} is too old; Notflix needs Caddy 2.8 or newer.`;
    }
  } catch (err) {
    info.error = `Caddy at ${bin} could not be run: ${err instanceof Error ? err.message.split("\n")[0] : err}`;
  }
  binaryCache.set(key, info);
  return { ...info };
}

/** @param {string} url @param {number} maxBytes @returns {Promise<Buffer>} */
async function download(url, maxBytes) {
  const res = await fetch(url, { redirect: "follow", headers: { "User-Agent": "Notflix-server" }, signal: AbortSignal.timeout(300_000) });
  if (!res.ok || !res.body) throw new Error(`download failed (HTTP ${res.status})`);
  const chunks = [];
  let size = 0;
  for await (const chunk of /** @type {any} */ (res.body)) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("download is larger than expected; refused");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function arch() {
  return process.arch === "arm64" ? "arm64" : "amd64";
}

/**
 * Installs Caddy into <data>\proxy\bin (Windows):
 *  - "standard": the official release archive from GitHub, accepted only if its SHA-512 equals the
 *    value pinned in remote-access.mjs (from the release's signed checksums file);
 *  - "cloudflare": the same Caddy version with the caddy-dns/cloudflare module, built by Caddy's
 *    official build service (caddyserver.com/download). Those builds have no published checksum:
 *    it is accepted only if it runs, reports the pinned version and contains the module. Its
 *    SHA-256 is then recorded and checked before every start, so a later replacement is noticed.
 *    To avoid trusting the build service, build Caddy yourself with xcaddy and set its path instead.
 * @param {string} dataDir
 * @param {{ flavor: "standard" | "cloudflare", log?: (msg: string) => void }} opts
 * @returns {Promise<CaddyBinaryInfo>}
 */
export async function installCaddy(dataDir, opts) {
  if (process.platform !== "win32") {
    throw new Error("Automatic Caddy installation is for Windows. Install Caddy with your package manager (or build it with xcaddy) and set its path in Settings → Remote Access.");
  }
  const log = opts.log ?? (() => {});
  const pp = proxyPaths(dataDir);
  fs.mkdirSync(pp.binDir, { recursive: true });
  const tmp = path.join(pp.binDir, `download-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  fs.mkdirSync(tmp, { recursive: true });
  try {
    let exe;
    let source;
    if (opts.flavor === "standard") {
      const name = `caddy_${CADDY_VERSION}_windows_${arch()}.zip`;
      const url = `https://github.com/caddyserver/caddy/releases/download/v${CADDY_VERSION}/${name}`;
      log(`Downloading ${url}`);
      const zip = await download(url, 80 * 1024 * 1024);
      const got = crypto.createHash("sha512").update(zip).digest("hex");
      if (got !== CADDY_RELEASE_SHA512[arch()]) throw new Error(`The downloaded Caddy archive's SHA-512 does not match the published checksum (got ${got.slice(0, 16)}…). Nothing was installed.`);
      log("SHA-512 matches the published release checksum");
      const zipFile = path.join(tmp, name);
      fs.writeFileSync(zipFile, zip);
      // Windows' own tar.exe (bsdtar, part of Windows 10/11) reads zip archives. Named by full path:
      // another tar on PATH (Git's GNU tar) would read "C:" as a remote host.
      const bsdtar = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
      execFileSync(bsdtar, ["-xf", name, "caddy.exe"], { cwd: tmp, windowsHide: true, timeout: 120_000 });
      exe = path.join(tmp, "caddy.exe");
      source = "release";
    } else {
      const url = `https://caddyserver.com/api/download?os=windows&arch=${arch()}&p=${encodeURIComponent("github.com/caddy-dns/cloudflare")}&version=v${CADDY_VERSION}`;
      log(`Downloading Caddy ${CADDY_VERSION} with the Cloudflare DNS module from caddyserver.com`);
      const bytes = await download(url, 150 * 1024 * 1024);
      if (bytes.subarray(0, 2).toString("latin1") !== "MZ") throw new Error("The build service did not return a Windows program. Nothing was installed.");
      exe = path.join(tmp, "caddy.exe");
      fs.writeFileSync(exe, bytes);
      source = "caddyserver.com";
    }
    const version = (await runCaddy(exe, ["version"])).trim();
    if (!version.startsWith(`v${CADDY_VERSION}`)) throw new Error(`The downloaded Caddy reports ${version.split(/\s+/)[0]}, expected v${CADDY_VERSION}. Nothing was installed.`);
    const modules = await runCaddy(exe, ["list-modules"]);
    const cloudflare = modules.split(/\r?\n/).some((l) => l.trim() === CLOUDFLARE_DNS_MODULE);
    if (opts.flavor === "cloudflare" && !cloudflare) throw new Error("The downloaded Caddy does not contain the Cloudflare DNS module. Nothing was installed.");
    const sha256 = sha256File(exe);
    // Replace the old binary only when the new one is verified (it may be running: rename it away).
    if (fs.existsSync(pp.managedBinary)) {
      const old = `${pp.managedBinary}.old-${Date.now()}`;
      fs.renameSync(pp.managedBinary, old);
      try {
        fs.rmSync(old, { force: true });
      } catch {
        /* still running: removed on a later install */
      }
    }
    fs.renameSync(exe, pp.managedBinary);
    writeJsonAtomic(pp.manifestFile, { version: `v${CADDY_VERSION}`, source, sha256, cloudflare, installedAt: new Date().toISOString() });
    log(`Installed Caddy v${CADDY_VERSION} (${source}${cloudflare ? ", Cloudflare DNS module" : ""}); SHA-256 ${sha256}`);
    binaryCache.clear();
    return inspectCaddy(dataDir, {});
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const f of fs.readdirSync(pp.binDir)) {
      if (f.includes(".old-")) {
        try {
          fs.rmSync(path.join(pp.binDir, f), { force: true });
        } catch {
          /* in use */
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Listener and certificate check (reporting only)

/**
 * The CA certificates clients are expected to trust: Node's bundled Mozilla list plus, when this
 * Node can read it, the operating system's store (where an enterprise or self-run CA would live).
 */
function trustedCas() {
  /** @type {string[]} */
  let cas = [...tls.rootCertificates];
  try {
    const getCa = /** @type {any} */ (tls).getCACertificates;
    if (typeof getCa === "function") cas = [...new Set([...getCa("default"), ...getCa("system")])];
  } catch {
    /* older Node: bundled list only */
  }
  return cas;
}

/**
 * @typedef {object} ListenerCheck
 * @property {string} checkedAt
 * @property {boolean} listening    a TLS handshake completed on the local port
 * @property {boolean} health       GET /api/health through it answered as Notflix
 * @property {string | null} error
 * @property {null | { subject: string, issuer: string, sans: string[], validFrom: string, validTo: string, daysLeft: number, trusted: boolean, trustError: string | null, hostnameMatches: boolean, fingerprint256: string }} certificate
 */

/**
 * Connects to the listener on this computer the way a client would (SNI = the configured name)
 * and reports what it presents. This proves the local listener works; it says nothing about
 * whether the router forwards the port from the internet.
 * @param {{ host: string, port: number, bindAddress?: string }} ra
 * @returns {Promise<ListenerCheck>}
 */
export function checkListener(ra, timeoutMs = 8_000) {
  const connectHost = ra.bindAddress && ra.bindAddress !== "0.0.0.0" && ra.bindAddress !== "::" ? ra.bindAddress : "127.0.0.1";
  const ip = isIpHost(ra.host);
  const hostHeader = new URL(remoteUrl(ra) ?? "https://localhost").host;
  /** @type {ListenerCheck} */
  const result = { checkedAt: new Date().toISOString(), listening: false, health: false, error: null, certificate: null };
  return new Promise((resolve) => {
    const req = https.request(
      {
        host: connectHost,
        port: ra.port,
        path: "/api/health",
        method: "GET",
        headers: { Host: hostHeader, Accept: "application/json", "User-Agent": "Notflix-listener-check" },
        // SNI cannot carry an IP address; for an IP the server picks the certificate by address.
        servername: ip ? undefined : ra.host,
        ca: trustedCas(),
        // Reporting only: the handshake must complete so the certificate can be described. Whether
        // a client would accept it is computed below (authorized + hostname check).
        rejectUnauthorized: false,
        agent: false,
        timeout: timeoutMs,
      },
      (res) => {
        const socket = /** @type {tls.TLSSocket} */ (res.socket);
        result.listening = true;
        result.certificate = describeCertificate(socket, ra.host);
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d) => {
          if (body.length < 4096) body += d;
        });
        res.on("end", () => {
          try {
            const j = JSON.parse(body);
            result.health = res.statusCode === 200 && j?.ok === true && j?.service === "notflix";
          } catch {
            result.health = false;
          }
          if (!result.health) result.error = `The listener answered HTTP ${res.statusCode}, not the Notflix API.`;
          resolve(result);
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", (err) => {
      const code = /** @type {NodeJS.ErrnoException} */ (err).code;
      result.error =
        code === "ECONNREFUSED"
          ? `Nothing is listening on port ${ra.port} on this computer.`
          : /alert|handshake|SSL|certificate/i.test(err.message)
            ? `The TLS handshake failed: ${err.message}. The certificate may not have been issued yet.`
            : err.message;
      resolve(result);
    });
    req.end();
  });
}

/** @param {tls.TLSSocket} socket @param {string} host */
function describeCertificate(socket, host) {
  const cert = socket.getPeerCertificate();
  if (!cert || !cert.valid_to) return null;
  const sans = (cert.subjectaltname ?? "").split(/,\s*/).filter(Boolean).map((s) => s.replace(/^(DNS|IP Address):/, ""));
  const identityError = tls.checkServerIdentity(host, cert);
  const validTo = new Date(cert.valid_to);
  const flat = (/** @type {any} */ o) => (o ? Object.entries(o).map(([k, v]) => `${k}=${v}`).join(", ") : "");
  return {
    subject: flat(cert.subject),
    issuer: flat(cert.issuer),
    sans,
    validFrom: new Date(cert.valid_from).toISOString(),
    validTo: validTo.toISOString(),
    daysLeft: Math.floor((validTo.getTime() - Date.now()) / 86_400_000),
    trusted: socket.authorized === true && !identityError,
    trustError: socket.authorized ? (identityError ? identityError.message : null) : String(socket.authorizationError ?? "not trusted"),
    hostnameMatches: !identityError,
    fingerprint256: cert.fingerprint256,
  };
}

/**
 * Certificate events from Caddy's JSON log: the latest issuance/renewal success and failure.
 * @param {string} logFile
 * @returns {{ lastSuccessAt: string | null, lastError: string | null, lastErrorAt: string | null }}
 */
export function acmeEvents(logFile) {
  const out = { lastSuccessAt: /** @type {string | null} */ (null), lastError: /** @type {string | null} */ (null), lastErrorAt: /** @type {string | null} */ (null) };
  let text = "";
  try {
    const fd = fs.openSync(logFile, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 256 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      text = buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return out;
  }
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const logger = String(e.logger ?? "");
    const msg = String(e.msg ?? "");
    if (!logger.startsWith("tls")) continue;
    const at = typeof e.ts === "number" ? new Date(e.ts * 1000).toISOString() : null;
    if (/certificate obtained successfully|certificate renewed successfully/i.test(msg)) {
      out.lastSuccessAt = at;
    } else if (e.level === "error" && /obtain|renew|could not get certificate|job failed|solving challenge|challenge/i.test(msg + " " + (e.error ?? ""))) {
      out.lastErrorAt = at;
      out.lastError = redact(`${msg}${e.error ? `: ${e.error}` : ""}`).slice(0, 600);
    }
  }
  return out;
}

/** Removes anything that looks like a token from log text before it is shown. */
function redact(/** @type {string} */ s) {
  return s.replace(/(Bearer\s+|token[=:]\s*)[A-Za-z0-9._~+/-]{12,}/gi, "$1[redacted]");
}

// ---------------------------------------------------------------------------------------------
// Port checks

/** @param {number} port @param {string} [host] @returns {Promise<string | null>} null when free, else the error code */
export function portBindProblem(port, host) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", (err) => resolve(/** @type {NodeJS.ErrnoException} */ (err).code ?? "error"));
    s.listen({ port, host: host || undefined, exclusive: true }, () => s.close(() => resolve(null)));
  });
}

/** Best-effort description of the program listening on a port (Windows). */
export function portHolder(/** @type {number} */ port) {
  if (process.platform !== "win32") return null;
  try {
    const out = execFileSync("netstat.exe", ["-ano", "-p", "TCP"], { windowsHide: true, timeout: 5_000 }).toString();
    for (const line of out.split(/\r?\n/)) {
      const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/.exec(line);
      if (m && Number(m[1]) === port && Number(m[2]) > 0) {
        const pid = Number(m[2]);
        let name = "a program";
        try {
          const row = execFileSync("tasklist.exe", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { windowsHide: true, timeout: 5_000 }).toString().trim();
          name = /^"([^"]+)"/.exec(row)?.[1] ?? name;
        } catch {
          /* ignore */
        }
        return `${name} (PID ${pid})`;
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Supervisor (used by server.mjs)

/** Command line of a process, or null (used to recognise a Caddy left behind by a crashed server). */
function commandLineOf(/** @type {number} */ pid) {
  try {
    if (process.platform === "win32") {
      return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').CommandLine`], {
        windowsHide: true,
        timeout: 15_000,
      })
        .toString()
        .trim();
    }
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
  } catch {
    return null;
  }
}

function alive(/** @type {number} */ pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs Caddy while remote access is enabled and the configuration is complete; restarts it when
 * the configuration (or the web server's port) changes, and after a crash with backoff.
 * @param {{
 *   dataDir: string,
 *   log: (...args: unknown[]) => void,
 *   readConfig: () => import("./config.mjs").ServerConfig,
 *   readSecrets: () => { cloudflareApiToken?: string },
 *   enginePort: () => number,
 *   proxyKey: string,
 * }} opts
 */
export function createProxySupervisor(opts) {
  const pp = proxyPaths(opts.dataDir);
  /** @type {import("node:child_process").ChildProcess | null} */
  let child = null;
  let childSignature = "";
  let stopping = false;
  let restartTimer = /** @type {NodeJS.Timeout | null} */ (null);
  let probeTimer = /** @type {NodeJS.Timeout | null} */ (null);
  let backoffMs = 2_000;
  let startedAt = 0;
  /** @type {{ host: string, port: number } | null} */
  let web = null;
  /** @type {Record<string, any>} */
  let status = { state: "off" };
  let applying = Promise.resolve();

  function writeStatus(/** @type {Record<string, any>} */ patch) {
    status = { ...status, ...patch, pid: child?.pid ?? null, updatedAt: new Date().toISOString(), supervisorPid: process.pid };
    try {
      writeJsonAtomic(pp.statusFile, status);
    } catch (err) {
      opts.log("could not write proxy status:", err instanceof Error ? err.message : err);
    }
  }

  /** A Caddy started by an earlier server process that did not get to stop it (crash, forced kill). */
  function reapOrphan() {
    const rec = readJson(pp.pidFile, /** @type {any} */ (null));
    if (!rec || !Number.isInteger(rec.pid) || rec.pid === child?.pid) return;
    if (alive(rec.pid)) {
      const cmd = commandLineOf(rec.pid);
      // Only a Caddy running this installation's Caddyfile, never another program that reused the PID.
      if (cmd && /caddy/i.test(cmd) && cmd.toLowerCase().includes(pp.caddyfile.toLowerCase())) {
        opts.log(`Stopping a proxy left running by an earlier start (PID ${rec.pid})`);
        try {
          process.kill(rec.pid);
        } catch {
          /* already gone */
        }
      }
    }
    fs.rmSync(pp.pidFile, { force: true });
  }

  function kill() {
    const c = child;
    child = null;
    childSignature = "";
    if (!c) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => resolve(undefined);
      if (c.exitCode !== null || c.signalCode !== null) return done();
      c.once("exit", done);
      try {
        c.kill();
      } catch {
        done();
      }
      setTimeout(done, 5_000).unref();
    }).finally(() => fs.rmSync(pp.pidFile, { force: true }));
  }

  function scheduleProbe(delayMs) {
    if (probeTimer) clearTimeout(probeTimer);
    probeTimer = setTimeout(probe, delayMs);
    probeTimer.unref();
  }

  async function probe() {
    const cfg = opts.readConfig();
    const ra = cfg.remoteAccess;
    if (!child || !ra.enabled) return;
    const check = await checkListener(ra);
    const acme = acmeEvents(pp.logFile);
    if (!child) return;
    // The port accepts connections but no certificate is served yet (ACME still working, or failing).
    const pending = !check.listening && /TLS handshake/.test(check.error ?? "");
    const state = check.listening ? "running" : pending ? "certificate-pending" : "starting";
    const message = pending
      ? acme.lastError
        ? `The certificate could not be obtained yet: ${acme.lastError}`
        : "Waiting for the certificate (the first one can take a minute or two)."
      : check.listening
        ? null
        : check.error;
    writeStatus({ state, message, listener: check, acme });
    // Until a certificate is served, check often; afterwards twice an hour (renewals, expiry).
    scheduleProbe(check.certificate ? 30 * 60_000 : 15_000);
  }

  async function startChild(/** @type {import("./config.mjs").ServerConfig} */ cfg, /** @type {string} */ signature, /** @type {any} */ extra) {
    const ra = cfg.remoteAccess;
    const conflict = await portBindProblem(ra.port, ra.bindAddress);
    if (conflict) {
      const holder = conflict === "EADDRINUSE" ? portHolder(ra.port) : null;
      writeStatus({
        state: "port-conflict",
        message:
          conflict === "EADDRINUSE"
            ? `Port ${ra.port} is already in use${holder ? ` by ${holder}` : " by another program"}. Choose another HTTPS port or stop that program.`
            : conflict === "EACCES"
              ? `Notflix is not allowed to listen on port ${ra.port} (${conflict}).`
              : `Port ${ra.port} cannot be used (${conflict}).`,
      });
      scheduleRestart();
      return;
    }
    fs.mkdirSync(pp.storageDir, { recursive: true });
    fs.mkdirSync(pp.homeDir, { recursive: true });
    const secrets = opts.readSecrets();
    /** @type {NodeJS.ProcessEnv} */
    const env = {
      // A minimal environment: Caddy gets the secrets it needs and nothing else from this process.
      SystemRoot: process.env.SystemRoot,
      windir: process.env.windir,
      PATH: process.env.PATH,
      TEMP: process.env.TEMP ?? os.tmpdir(),
      TMP: process.env.TMP ?? os.tmpdir(),
      HOME: pp.homeDir,
      USERPROFILE: pp.homeDir,
      APPDATA: pp.homeDir,
      XDG_DATA_HOME: pp.homeDir,
      XDG_CONFIG_HOME: pp.homeDir,
      [ENV_PROXY_KEY]: opts.proxyKey,
    };
    if (ra.certMode === "dns-cloudflare") env[ENV_CLOUDFLARE_TOKEN] = secrets.cloudflareApiToken ?? "";
    const out = fs.openSync(pp.consoleLog, "a");
    let c;
    try {
      c = spawn(extra.binary, ["run", "--config", pp.caddyfile, "--adapter", "caddyfile"], { env, windowsHide: true, stdio: ["ignore", out, out], cwd: pp.dir });
    } finally {
      fs.closeSync(out);
    }
    child = c;
    childSignature = signature;
    startedAt = Date.now();
    writeJsonAtomic(pp.pidFile, { pid: c.pid, startedAt: new Date(startedAt).toISOString(), config: pp.caddyfile });
    writeStatus({ state: "starting", message: null, since: new Date(startedAt).toISOString() });
    opts.log(`HTTPS proxy started (PID ${c.pid}) for ${remoteUrl(ra)} → http://${extra.upstream}`);
    c.once("error", (err) => {
      opts.log("HTTPS proxy could not start:", err.message);
    });
    c.once("exit", (code, signal) => {
      if (child !== c) return; // replaced or stopped on purpose
      child = null;
      childSignature = "";
      fs.rmSync(pp.pidFile, { force: true });
      const tail = consoleTail();
      const inUse = /address already in use|bind: Only one usage/i.test(tail);
      writeStatus({
        state: inUse ? "port-conflict" : "error",
        message: inUse
          ? `Port ${ra.port} is already in use by another program.`
          : `The HTTPS proxy stopped unexpectedly (${signal ?? `exit code ${code}`}). ${tail ? `Last message: ${tail}` : ""}`.trim(),
      });
      opts.log(`HTTPS proxy exited (${signal ?? code})`);
      if (Date.now() - startedAt > 5 * 60_000) backoffMs = 2_000;
      scheduleRestart();
    });
    scheduleProbe(1_500);
  }

  function consoleTail() {
    try {
      const text = fs.readFileSync(pp.consoleLog, "utf8").slice(-4000);
      const lines = text.trim().split(/\r?\n/).slice(-6);
      for (const l of lines.reverse()) {
        try {
          const e = JSON.parse(l);
          if (e.level === "error" || e.level === "fatal" || /error/i.test(e.msg ?? "")) return redact(`${e.msg ?? ""}${e.error ? `: ${e.error}` : ""}`).slice(0, 400);
        } catch {
          if (/error|fail/i.test(l)) return redact(l).slice(0, 400);
        }
      }
    } catch {
      /* none */
    }
    return "";
  }

  function scheduleRestart() {
    if (stopping || restartTimer) return;
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 3, 5 * 60_000);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      void apply(web, true);
    }, delay);
    restartTimer.unref();
  }

  /**
   * Brings the proxy in line with the configuration. `listening`: where the web server listens.
   * @param {{ host: string, port: number } | null} listening
   */
  function apply(listening, retry = false) {
    if (listening) web = listening;
    applying = applying.then(() => applyNow(retry)).catch((err) => {
      opts.log("HTTPS proxy:", err instanceof Error ? err.message : err);
      writeStatus({ state: "error", message: err instanceof Error ? err.message : String(err) });
    });
    return applying;
  }

  async function applyNow(retry) {
    if (stopping) return;
    const cfg = opts.readConfig();
    const ra = cfg.remoteAccess;
    const base = { host: ra.host || null, port: ra.port, url: remoteUrl(ra), certMode: ra.certMode, problems: [], warnings: [] };
    if (!ra.enabled || !web) {
      await kill();
      if (probeTimer) clearTimeout(probeTimer);
      writeStatus({ ...base, state: "off", message: null, listener: null, binary: null });
      return;
    }
    const secrets = opts.readSecrets();
    const plan = remotePlan(ra, {
      webPort: web.port,
      enginePort: opts.enginePort(),
      cloudflareToken: Boolean(secrets.cloudflareApiToken),
      fileExists: (p) => fs.existsSync(p),
    });
    if (plan.problems.length) {
      await kill();
      writeStatus({ ...base, problems: plan.problems, warnings: plan.warnings, state: "config-error", message: plan.problems[0], listener: null });
      return;
    }
    const binary = await inspectCaddy(opts.dataDir, ra);
    if (binary.error || (ra.certMode === "dns-cloudflare" && !binary.cloudflare)) {
      await kill();
      writeStatus({
        ...base,
        warnings: plan.warnings,
        binary,
        state: "binary-missing",
        message:
          binary.error ??
          "This Caddy has no Cloudflare DNS module, which automatic certificates through Cloudflare need. Install the Cloudflare build from Settings → Remote Access (or build Caddy with xcaddy and set its path).",
        listener: null,
      });
      return;
    }
    const upstreamHost = web.host === "0.0.0.0" || web.host === "::" ? "127.0.0.1" : net.isIPv6(web.host) ? `[${web.host}]` : web.host;
    const upstream = `${upstreamHost}:${web.port}`;
    const text = renderCaddyfile(ra, { upstream, storageDir: pp.storageDir, logFile: pp.logFile });
    const tokenHash = ra.certMode === "dns-cloudflare" ? crypto.createHash("sha256").update(secrets.cloudflareApiToken ?? "").digest("hex").slice(0, 12) : "";
    const certStamp = ra.certMode === "files" ? [ra.certFile, ra.keyFile].map((f) => fs.statSync(f).mtimeMs).join("/") : "";
    const signature = crypto.createHash("sha256").update([text, binary.path, binary.sha256, tokenHash, certStamp].join("\n")).digest("hex");
    if (child && signature === childSignature && !retry) {
      writeStatus({ ...base, warnings: plan.warnings, binary });
      return;
    }
    await kill();
    writeFileAtomic(pp.caddyfile, text);
    // Catch configuration errors before replacing a working listener.
    try {
      await runCaddy(binary.path, ["validate", "--config", pp.caddyfile, "--adapter", "caddyfile"], 30_000);
    } catch (err) {
      const detail = redact(String(/** @type {any} */ (err).stderr ?? "").split(/\r?\n/).filter((l) => /error/i.test(l)).slice(-1)[0] ?? "").slice(0, 400);
      writeStatus({ ...base, warnings: plan.warnings, binary, state: "config-error", message: `Caddy rejected the generated configuration. ${detail}`.trim(), listener: null });
      return;
    }
    writeStatus({ ...base, warnings: plan.warnings, binary, trustedExpected: plan.trusted, listener: null, acme: acmeEvents(pp.logFile) });
    await startChild(cfg, signature, { binary: binary.path, upstream });
  }

  /** Files of the "files" certificate mode: restart the proxy when they are renewed. */
  let lastCertStamp = "";
  const certWatch = setInterval(() => {
    const ra = opts.readConfig().remoteAccess;
    if (!ra.enabled || ra.certMode !== "files" || !child) return;
    let stamp = "";
    try {
      stamp = [ra.certFile, ra.keyFile].map((f) => fs.statSync(f).mtimeMs).join("/");
    } catch {
      return;
    }
    if (lastCertStamp && stamp !== lastCertStamp) {
      opts.log("Certificate files changed; restarting the HTTPS proxy to load them");
      void apply(null);
    }
    lastCertStamp = stamp;
  }, 60_000);
  certWatch.unref();

  return {
    apply,
    /** Re-runs the listener check now (Settings → Remote Access → Check). */
    probeNow: () => probe(),
    status: () => status,
    async stop() {
      stopping = true;
      clearInterval(certWatch);
      if (restartTimer) clearTimeout(restartTimer);
      if (probeTimer) clearTimeout(probeTimer);
      await kill();
      try {
        fs.rmSync(pp.statusFile, { force: true });
      } catch {
        /* ignore */
      }
    },
    reapOrphan,
    /** Last resort on process exit (crash, process.exit): never leave the proxy running alone. */
    killSync() {
      try {
        child?.kill();
      } catch {
        /* gone */
      }
    },
  };
}
