import { NextRequest, NextResponse } from "next/server";
import { clearedSessionCookie, createSessionToken, getViewer, identityVerified, sessionCookieOptions } from "@/lib/auth";
import { clearedProfileCookie } from "@/lib/session";
import { hasOwner, isAdminRole, publicUserState } from "@/lib/users";
import { DEVICE_SESSION_MS } from "@/lib/device-auth";

/** Renew a linked device's session when it has used more than a day of its 30 days. */
const RENEW_AFTER_MS = 24 * 60 * 60 * 1000;

export async function GET(request: NextRequest) {
  const viewer = await getViewer();
  if (!viewer) {
    // Clear a cookie that is invalid, revoked or belongs to an account that no longer exists.
    // Otherwise the proxy keeps treating the browser as signed in and bounces it between "/" and "/profiles".
    const response = NextResponse.json({ user: null }, { status: 401 });
    if (request.cookies.has("notflix_session")) response.cookies.set(clearedSessionCookie(request));
    if (request.cookies.has("notflix_profile")) response.cookies.set(clearedProfileCookie(request));
    return response;
  }
  const state = publicUserState(viewer.state);
  const admin = isAdminRole(viewer.role);
  const auth = viewer.auth;
  const response = NextResponse.json({
    user: {
      id: viewer.user.id,
      name: viewer.user.name,
      // Who is signed in when it is not the account itself (authentik user, or the approver of a linked device).
      ...(auth.kind === "authentik" ? { displayName: auth.identity.name ?? auth.identity.username } : {}),
      ...(auth.kind === "device" ? { displayName: auth.grant.approverName } : {}),
      role: viewer.role,
      isAdmin: admin,
      // "password" (Notflix sign-in), "authentik" (signed in through authentik) or "device" (linked app).
      auth: auth.kind,
      identityVerified: identityVerified(auth),
      // Administrators assign playback quality and delete profiles; everyone else may create profiles.
      canManageProfiles: admin,
    },
    // The server's record of this browser's profile (signed cookie), not a client-chosen value.
    state: { ...state, activeProfileId: viewer.profile?.id ?? null },
    maturity: viewer.maturity,
    ownerClaimable: !hasOwner(),
  });
  if (auth.kind === "device" && auth.exp - Date.now() < DEVICE_SESSION_MS - RENEW_AFTER_MS) {
    const token = await createSessionToken(viewer.user.id, { grant: auth.grant.id, ttlMs: DEVICE_SESSION_MS });
    response.cookies.set({ ...sessionCookieOptions(token, request), maxAge: DEVICE_SESSION_MS / 1000 });
  }
  return response;
}
