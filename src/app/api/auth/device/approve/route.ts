import { NextRequest, NextResponse } from "next/server";
import { getViewer } from "@/lib/auth";
import { DeviceAuthError, decideDeviceAuth, describePending, type GrantVia } from "@/lib/device-auth";
import { clientAddress, recordHit, retryAfter, tooManyAttempts } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const LOOKUPS_PER_SESSION = { max: 30, windowMs: 15 * 60_000 };

/**
 * Device sign-in, step 2: a signed-in person (normally through authentik, at <publicUrl>/link)
 * looks up the code their device shows and approves or declines it. The device gets the approver's
 * role, never more. Code lookups are rate limited so codes cannot be guessed.
 */
async function approverOrError(request: NextRequest) {
  const viewer = await getViewer();
  if (!viewer) return { error: NextResponse.json({ error: "Sign in required" }, { status: 401 }) };
  const key = `device-lookup:${viewer.user.id}:${clientAddress(request)}`;
  const wait = retryAfter(key, LOOKUPS_PER_SESSION);
  if (wait > 0) {
    const limited = tooManyAttempts(wait, "code attempts");
    return { error: NextResponse.json(limited.body, limited.init) };
  }
  recordHit(key, LOOKUPS_PER_SESSION);
  return { viewer };
}

export async function GET(request: NextRequest) {
  const r = await approverOrError(request);
  if (r.error) return r.error;
  const info = describePending(request.nextUrl.searchParams.get("code"));
  if (!info || info.status !== "pending") {
    return NextResponse.json({ error: "That code isn't valid or has expired. Start again on your device.", code: "invalid_code" }, { status: 404 });
  }
  return NextResponse.json({ request: info });
}

export async function POST(request: NextRequest) {
  const r = await approverOrError(request);
  if (r.error) return r.error;
  const viewer = r.viewer!;
  const body = (await request.json().catch(() => ({}))) as { code?: unknown; approve?: unknown };
  const auth = viewer.auth;
  const via: GrantVia =
    auth.kind === "authentik" ? "authentik" : auth.kind === "device" ? (auth.grant.via === "authentik" ? "authentik" : "device") : "password";
  try {
    const result = decideDeviceAuth(
      body.code,
      {
        userId: viewer.user.id,
        // A linked app never gets owner rights (server settings and credentials stay in a browser).
        role: viewer.role === "owner" ? "admin" : viewer.role,
        via,
        subject: auth.kind === "authentik" ? auth.identity.subject : auth.kind === "device" ? auth.grant.approverSubject : null,
        name: auth.kind === "authentik" ? auth.identity.username : auth.kind === "device" ? auth.grant.approverName : viewer.user.name,
      },
      body.approve === true
    );
    return NextResponse.json({ ok: true, approved: body.approve === true, deviceName: result.deviceName });
  } catch (err) {
    if (err instanceof DeviceAuthError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    throw err;
  }
}
