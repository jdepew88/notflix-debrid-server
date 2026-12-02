/**
 * Device sign-in for the TV and phone/tablet apps (the OAuth device-authorization pattern, RFC 8628).
 *
 *   1. The app (on the LAN, talking to this server directly) asks for a code: POST /api/auth/device/start.
 *      It gets a secret `deviceCode` (kept on the device) and a short `userCode` to show.
 *   2. The person opens `<publicUrl>/link?code=…` in a browser. That address goes through authentik
 *      (or, without authentik, the normal Notflix sign-in), and they approve the device there.
 *   3. The app polls POST /api/auth/device/token with its deviceCode and receives a normal Notflix
 *      session cookie bound to a revocable *grant* that carries the approver's role.
 *
 * Nothing reusable is ever shown or stored on the device besides its own session cookie: no password,
 * no proxy header, no authentik token. The user code alone cannot sign anyone in: the session goes
 * only to the device holding the matching deviceCode, and only after a signed-in person approves.
 * Pending requests live in memory (10 minutes); grants live in <data>/db/device-grants.json.
 */
import { createHash, randomBytes, randomInt } from "crypto";
import path from "path";
import { getDataPath } from "./data-path";
import { readJson, withFileLock, writeJsonAtomic } from "./install/store.mjs";
import type { AccountRole } from "./users";

export const DEVICE_CODE_TTL_MS = 10 * 60_000;
export const DEVICE_POLL_INTERVAL_S = 5;
/** A linked device stays signed in for 30 days after its last check-in (renewed by /api/auth/me). */
export const DEVICE_SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PENDING = 200;
const MAX_PENDING_PER_PEER = 10;
/** No vowels (no accidental words), no look-alikes (0/O, 1/I/L). */
const USER_CODE_ALPHABET = "BCDFGHJKMNPQRSTVWXZ";

export type GrantVia = "authentik" | "password" | "device";

export interface DeviceGrant {
  id: string;
  userId: string;
  role: AccountRole;
  /** How the approver was signed in. */
  via: GrantVia;
  /** authentik user (subject + username) or the Notflix account name of the approver. */
  approverSubject: string | null;
  approverName: string;
  deviceName: string;
  platform: string;
  createdAt: string;
  lastSeenAt: string;
  revokedAt?: string;
}

interface Pending {
  key: string;
  userCode: string;
  deviceName: string;
  platform: string;
  peer: string;
  createdAt: number;
  expiresAt: number;
  lastPollAt: number;
  status: "pending" | "approved" | "denied";
  grantId?: string;
  approvedUserId?: string;
}

const g = globalThis as unknown as { __notflixDeviceAuth?: Map<string, Pending> };
const pending = (g.__notflixDeviceAuth ??= new Map());

const hash = (deviceCode: string) => createHash("sha256").update(deviceCode).digest("hex");

function sweep(now = Date.now()) {
  for (const [k, p] of pending) if (p.expiresAt <= now) pending.delete(k);
}

export function normalizeUserCode(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const code = input.toUpperCase().replace(/[^A-Z]/g, "");
  return code.length === 8 && [...code].every((c) => USER_CODE_ALPHABET.includes(c)) ? code : null;
}

export function formatUserCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function cleanText(v: unknown, fallback: string, max = 60): string {
  const t = typeof v === "string" ? v.replace(/[\u0000-\u001f<>]/g, "").replace(/\s+/g, " ").trim() : "";
  return (t || fallback).slice(0, max);
}

export class DeviceAuthError extends Error {
  constructor(message: string, public code: string, public status = 400) {
    super(message);
  }
}

/** Step 1: a new pending request. */
export function startDeviceAuth(input: { deviceName?: unknown; platform?: unknown; peer: string }) {
  const now = Date.now();
  sweep(now);
  if (pending.size >= MAX_PENDING) throw new DeviceAuthError("Too many sign-in requests are waiting. Try again in a few minutes.", "busy", 429);
  if ([...pending.values()].filter((p) => p.peer === input.peer).length >= MAX_PENDING_PER_PEER) {
    throw new DeviceAuthError("Too many sign-in requests from this device. Try again in a few minutes.", "rate_limited", 429);
  }
  const deviceCode = randomBytes(32).toString("base64url");
  let userCode = "";
  do {
    userCode = Array.from({ length: 8 }, () => USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)]).join("");
  } while ([...pending.values()].some((p) => p.userCode === userCode));
  const key = hash(deviceCode);
  pending.set(key, {
    key,
    userCode,
    deviceName: cleanText(input.deviceName, "Notflix app"),
    platform: cleanText(input.platform, "android", 20).toLowerCase(),
    peer: input.peer,
    createdAt: now,
    expiresAt: now + DEVICE_CODE_TTL_MS,
    lastPollAt: 0,
    status: "pending",
  });
  return { deviceCode, userCode: formatUserCode(userCode), expiresIn: DEVICE_CODE_TTL_MS / 1000, interval: DEVICE_POLL_INTERVAL_S };
}

/** What the approval page shows for a code (null when unknown or expired). */
export function describePending(userCode: unknown): { userCode: string; deviceName: string; platform: string; expiresAt: number; status: Pending["status"] } | null {
  const code = normalizeUserCode(userCode);
  if (!code) return null;
  sweep();
  const p = [...pending.values()].find((x) => x.userCode === code);
  return p ? { userCode: formatUserCode(p.userCode), deviceName: p.deviceName, platform: p.platform, expiresAt: p.expiresAt, status: p.status } : null;
}

export interface Approver {
  userId: string;
  role: AccountRole;
  via: GrantVia;
  subject: string | null;
  name: string;
}

/** Step 2: a signed-in person approves (or denies) the code shown on their device. */
export function decideDeviceAuth(userCode: unknown, approver: Approver, approve: boolean): { deviceName: string } {
  const code = normalizeUserCode(userCode);
  sweep();
  const p = code ? [...pending.values()].find((x) => x.userCode === code) : undefined;
  if (!p) throw new DeviceAuthError("That code isn't valid or has expired. Start again on your device.", "invalid_code", 404);
  if (p.status !== "pending") throw new DeviceAuthError("That code was already used.", "already_used", 409);
  if (!approve) {
    p.status = "denied";
    return { deviceName: p.deviceName };
  }
  const grant = createGrant({ userId: approver.userId, role: approver.role, via: approver.via, approverSubject: approver.subject, approverName: approver.name, deviceName: p.deviceName, platform: p.platform });
  p.status = "approved";
  p.grantId = grant.id;
  p.approvedUserId = approver.userId;
  return { deviceName: p.deviceName };
}

export type PollResult =
  | { status: "pending" }
  | { status: "slow_down" }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "approved"; grant: DeviceGrant };

/** Step 3: the device polls with its secret deviceCode. An approval is handed out once. */
export function pollDeviceAuth(deviceCode: unknown): PollResult {
  if (typeof deviceCode !== "string" || deviceCode.length < 20 || deviceCode.length > 100) return { status: "expired" };
  const now = Date.now();
  sweep(now);
  const p = pending.get(hash(deviceCode));
  if (!p) return { status: "expired" };
  if (p.status === "denied") {
    pending.delete(p.key);
    return { status: "denied" };
  }
  if (p.status === "approved" && p.grantId) {
    pending.delete(p.key);
    const grant = getGrant(p.grantId);
    return grant && !grant.revokedAt ? { status: "approved", grant } : { status: "denied" };
  }
  const tooSoon = now - p.lastPollAt < (DEVICE_POLL_INTERVAL_S - 1) * 1000;
  p.lastPollAt = now;
  return tooSoon ? { status: "slow_down" } : { status: "pending" };
}

// --- Grants (persisted) ----------------------------------------------------------------------------

interface GrantsFile {
  grants: DeviceGrant[];
}

const grantsFile = () => path.join(getDataPath(), "device-grants.json");

function readGrants(): GrantsFile {
  const raw = readJson(grantsFile(), null) as GrantsFile | null;
  return { grants: Array.isArray(raw?.grants) ? raw!.grants.filter((x) => x && typeof x.id === "string") : [] };
}

function withGrants<T>(fn: (data: GrantsFile) => T): T {
  return withFileLock(`${grantsFile()}.lock`, () => {
    const data = readGrants();
    const result = fn(data);
    writeJsonAtomic(grantsFile(), data, { mode: 0o600 });
    return result;
  });
}

function createGrant(input: Omit<DeviceGrant, "id" | "createdAt" | "lastSeenAt">): DeviceGrant {
  const now = new Date().toISOString();
  const grant: DeviceGrant = { id: `g${randomBytes(12).toString("hex")}`, createdAt: now, lastSeenAt: now, ...input };
  withGrants((data) => {
    // Keep the file bounded: drop revoked grants older than 90 days.
    const cutoff = Date.now() - 90 * 86_400_000;
    data.grants = data.grants.filter((x) => !x.revokedAt || Date.parse(x.revokedAt) > cutoff);
    data.grants.push(grant);
  });
  return grant;
}

const seenCache = new Map<string, number>();

export function getGrant(id: string): DeviceGrant | null {
  return readGrants().grants.find((x) => x.id === id) ?? null;
}

/** Records use at most every 10 minutes (the file is not rewritten on every request). */
export function touchGrant(id: string): void {
  const now = Date.now();
  if ((seenCache.get(id) ?? 0) > now - 10 * 60_000) return;
  seenCache.set(id, now);
  try {
    withGrants((data) => {
      const grant = data.grants.find((x) => x.id === id);
      if (grant) grant.lastSeenAt = new Date(now).toISOString();
    });
  } catch {
    /* best effort */
  }
}

export function listGrants(userId: string): DeviceGrant[] {
  return readGrants().grants.filter((x) => x.userId === userId && !x.revokedAt);
}

export function revokeGrant(userId: string, id: string): boolean {
  return withGrants((data) => {
    const grant = data.grants.find((x) => x.id === id && x.userId === userId && !x.revokedAt);
    if (!grant) return false;
    grant.revokedAt = new Date().toISOString();
    return true;
  });
}

/** For tests. */
export function clearPendingDeviceAuth(): void {
  pending.clear();
}
