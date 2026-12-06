import { NextResponse } from "next/server";
import { SESSION_COOKIE, parseSessionToken } from "@/lib/session";
import { verifySignedMediaUrl } from "@/lib/signed-url";
import { serverConfig } from "@/lib/install/runtime";
import { identityFromHeaders } from "@/lib/proxy-identity";
import type { NextRequest } from "next/server";

const AUTH_ENTRY_PATHS = ["/", "/signup", "/login"];
const PROTECTED_PAGES = ["/browse", "/watch", "/profiles", "/settings", "/link"];
const SETUP_PAGE = "/setup";

/**
 * API routes reachable without a session cookie. Everything else under /api requires sign-in.
 * /api/setup/* and /api/config/* do their own authorization (setup code or owner session).
 */
const PUBLIC_API = ["/api/auth/", "/api/health", "/api/setup/", "/api/config/"];

/**
 * Media routes that may also be opened with a signed capability link (`ct`), for receivers such as
 * Chromecast that cannot send cookies. /api/proxy/stream additionally accepts its random stream
 * session id, which is itself an unguessable capability.
 */
const SIGNED_MEDIA_PREFIXES = ["/api/playback/", "/api/proxy/stream"];

/** Set by server.mjs from the TCP connection (any client-supplied value is overwritten). */
const PEER_HEADER = "x-notflix-peer";
/** Set by server.mjs on requests from the managed HTTPS proxy (src/lib/install/request-trust.mjs). */
const VIA_HEADER = "x-notflix-via";

/**
 * A session cookie that may sign someone in: any valid one, except password sessions where Notflix's
 * own sign-in is off (authentik only). Linked-app sessions (grant) are checked in full by the route.
 */
async function usableSession(token: string | undefined, passwordSignIn: boolean): Promise<boolean> {
  const session = token ? await parseSessionToken(token) : null;
  return !!session && (passwordSignIn || !!session.grant);
}

function isLoopback(address: string): boolean {
  const a = address.replace(/^::ffff:/i, "");
  return a === "::1" || a.startsWith("127.");
}

export async function proxy(request: NextRequest) {
  const { pathname, searchParams } = request.nextUrl;
  const cfg = serverConfig();

  // Defense in depth: without LAN access the server binds to loopback, but refuse remote peers
  // here too in case it was started on another interface. Requests from the managed HTTPS proxy
  // (marked by server.mjs, never by a client) are remote by design when remote access is on.
  const peer = request.headers.get(PEER_HEADER);
  const viaRemoteProxy = request.headers.get(VIA_HEADER) === "remote-https" && cfg.remoteAccess.enabled;
  if (!cfg.server.allowLan && peer && !isLoopback(peer) && !viaRemoteProxy) {
    return new NextResponse("This Notflix server only accepts connections from the computer it runs on.", { status: 403 });
  }

  // A verified authentik identity (trusted proxy peer + valid signed JWT) counts as signed in.
  const identity = await identityFromHeaders(request.headers);

  if (pathname.startsWith("/api/")) {
    if (PUBLIC_API.some((p) => pathname.startsWith(p))) return NextResponse.next();
    if (identity) return NextResponse.next();
    if (await usableSession(request.cookies.get(SESSION_COOKIE)?.value, cfg.accounts.passwordSignIn !== false)) return NextResponse.next();

    if (SIGNED_MEDIA_PREFIXES.some((p) => pathname.startsWith(p))) {
      if (searchParams.has("ct") && (await verifySignedMediaUrl(pathname, searchParams)) !== null) {
        return NextResponse.next();
      }
      if (pathname === "/api/proxy/stream" && /^[a-f0-9]{20}$/.test(searchParams.get("session") ?? "")) {
        return NextResponse.next();
      }
    }
    return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  }

  // First run: every page leads to the setup wizard until setup is complete.
  if (!cfg.setup.completed) {
    if (pathname === SETUP_PAGE) return NextResponse.next();
    return NextResponse.redirect(new URL(SETUP_PAGE, request.url));
  }

  const isAuthed = !!identity || (await usableSession(request.cookies.get(SESSION_COOKIE)?.value, cfg.accounts.passwordSignIn !== false));

  if (pathname === SETUP_PAGE) {
    // Setup is finished: the wizard cannot be restarted. The owner changes things in Settings.
    return NextResponse.redirect(new URL(isAuthed ? "/settings" : "/", request.url));
  }

  if (pathname === "/signup" && cfg.accounts.passwordSignIn === false) {
    return NextResponse.redirect(new URL("/", request.url));
  }

  if (AUTH_ENTRY_PATHS.includes(pathname)) {
    if (isAuthed) {
      const next = searchParams.get("next");
      const target = next && next.startsWith("/") && !next.startsWith("//") ? next : "/profiles";
      return NextResponse.redirect(new URL(target, request.url));
    }
    return NextResponse.next();
  }

  if (PROTECTED_PAGES.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
    if (!isAuthed) {
      const login = new URL("/", request.url);
      login.searchParams.set("next", pathname + request.nextUrl.search);
      return NextResponse.redirect(login);
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    "/",
    "/login",
    "/signup",
    "/setup",
    "/profiles",
    "/browse/:path*",
    "/watch/:path*",
    "/settings/:path*",
    "/settings",
    "/link",
    "/api/:path*",
  ],
};
