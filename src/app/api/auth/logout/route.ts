import { NextRequest, NextResponse } from "next/server";
import { getViewer } from "@/lib/auth";
import { clearedProfileCookie, clearedSessionCookie } from "@/lib/session";
import { revokeGrant } from "@/lib/device-auth";

/** authentik's outpost signs the browser out of the proxied application (and then of authentik). */
const AUTHENTIK_SIGN_OUT = "/outpost.goauthentik.io/sign_out";

export async function POST(request: NextRequest) {
  const viewer = await getViewer().catch(() => null);
  // A linked device that signs out gives up its grant; it needs approving again to come back.
  if (viewer?.auth.kind === "device") revokeGrant(viewer.user.id, viewer.auth.grant.id);
  const response = NextResponse.json({
    success: true,
    // Signed in through authentik: clearing Notflix cookies alone would sign the browser straight back in.
    ...(viewer?.auth.kind === "authentik" ? { signOutUrl: AUTHENTIK_SIGN_OUT } : {}),
  });
  response.cookies.set(clearedSessionCookie(request));
  response.cookies.set(clearedProfileCookie(request));
  return response;
}
