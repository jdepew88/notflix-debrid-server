import { NextRequest, NextResponse } from "next/server";
import { createSessionToken, sessionCookieOptions } from "@/lib/auth";
import { clearedProfileCookie } from "@/lib/session";
import { DEVICE_SESSION_MS, pollDeviceAuth } from "@/lib/device-auth";
import { getUserById } from "@/lib/users";

export const dynamic = "force-dynamic";

/**
 * Device sign-in, step 3 (public): the app polls with its secret device code. Answers follow RFC 8628
 * (`authorization_pending`, `slow_down`, `access_denied`, `expired_token`). On approval the response
 * sets the same session cookie a browser gets, bound to the device's revocable grant.
 */
export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => ({}))) as { deviceCode?: unknown };
  const result = pollDeviceAuth(body.deviceCode);
  const noStore = { "Cache-Control": "no-store" };
  switch (result.status) {
    case "pending":
      return NextResponse.json({ error: "Waiting for approval.", code: "authorization_pending" }, { status: 428, headers: noStore });
    case "slow_down":
      return NextResponse.json({ error: "Polling too fast.", code: "slow_down" }, { status: 429, headers: noStore });
    case "denied":
      return NextResponse.json({ error: "Sign-in was declined.", code: "access_denied" }, { status: 403, headers: noStore });
    case "expired":
      return NextResponse.json({ error: "This code has expired. Start again.", code: "expired_token" }, { status: 410, headers: noStore });
  }
  const { grant } = result;
  const user = getUserById(grant.userId);
  if (!user) return NextResponse.json({ error: "Sign-in was declined.", code: "access_denied" }, { status: 403, headers: noStore });
  const token = await createSessionToken(user.id, { grant: grant.id, ttlMs: DEVICE_SESSION_MS });
  const response = NextResponse.json({ user: { id: user.id, name: user.name, role: grant.role, auth: "device" } }, { headers: noStore });
  response.cookies.set({ ...sessionCookieOptions(token, request), maxAge: DEVICE_SESSION_MS / 1000 });
  response.cookies.set(clearedProfileCookie(request));
  return response;
}
