import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { listGrants, revokeGrant } from "@/lib/device-auth";

export const dynamic = "force-dynamic";

/** Administrators: apps linked through device sign-in, and revoking one (it must be approved again). */
export async function GET() {
  const viewer = await requireAdmin();
  if (viewer instanceof NextResponse) return viewer;
  const devices = listGrants(viewer.user.id).map((g) => ({
    id: g.id,
    deviceName: g.deviceName,
    platform: g.platform,
    role: g.role,
    via: g.via,
    approvedBy: g.approverName,
    createdAt: g.createdAt,
    lastSeenAt: g.lastSeenAt,
    current: viewer.auth.kind === "device" && viewer.auth.grant.id === g.id,
  }));
  return NextResponse.json({ devices });
}

export async function DELETE(request: NextRequest) {
  const viewer = await requireAdmin();
  if (viewer instanceof NextResponse) return viewer;
  const id = request.nextUrl.searchParams.get("id") ?? "";
  if (!/^g[a-f0-9]{24}$/.test(id) || !revokeGrant(viewer.user.id, id)) {
    return NextResponse.json({ error: "That device isn't linked.", code: "not_found" }, { status: 404 });
  }
  return NextResponse.json({ ok: true });
}
