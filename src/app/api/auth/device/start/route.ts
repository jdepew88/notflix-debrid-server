import { NextRequest, NextResponse } from "next/server";
import { serverConfig } from "@/lib/install/runtime";
import { authentikActive } from "@/lib/proxy-identity";
import { DeviceAuthError, startDeviceAuth } from "@/lib/device-auth";
import { clientAddress, recordHit, retryAfter, tooManyAttempts } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const START_PER_ADDRESS = { max: 20, windowMs: 15 * 60_000 };

/**
 * Device sign-in, step 1 (public): an app asks for a code to show. Available only when authentik
 * sign-in is set up with a public address, which is where the person approves the device.
 */
export async function POST(request: NextRequest) {
  const cfg = serverConfig().authentik;
  if (!authentikActive() || !cfg.publicUrl) {
    return NextResponse.json(
      { error: "Device sign-in isn't set up on this server. Sign in with a username and password.", code: "device_auth_unavailable" },
      { status: 404 }
    );
  }
  const peer = clientAddress(request);
  const key = `device-start:${peer}`;
  const wait = retryAfter(key, START_PER_ADDRESS);
  if (wait > 0) {
    const limited = tooManyAttempts(wait, "sign-in requests");
    return NextResponse.json(limited.body, limited.init);
  }
  recordHit(key, START_PER_ADDRESS);
  const body = (await request.json().catch(() => ({}))) as { deviceName?: unknown; platform?: unknown };
  try {
    const started = startDeviceAuth({ deviceName: body.deviceName, platform: body.platform, peer });
    const verificationUri = `${cfg.publicUrl}/link`;
    return NextResponse.json(
      {
        ...started,
        verificationUri,
        verificationUriComplete: `${verificationUri}?code=${encodeURIComponent(started.userCode)}`,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    if (err instanceof DeviceAuthError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    throw err;
  }
}
