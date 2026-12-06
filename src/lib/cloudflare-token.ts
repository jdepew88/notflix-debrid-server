import "server-only";

const API = "https://api.cloudflare.com/client/v4";

type CfResponse<T> = { success?: boolean; result?: T; errors?: Array<{ code?: number; message?: string }> };

async function cf<T>(path: string, token: string): Promise<{ status: number; body: CfResponse<T> | null }> {
  const res = await fetch(`${API}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": "Notflix-server" },
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as CfResponse<T> | null };
}

/**
 * Checks a Cloudflare API token before it is stored. The managed proxy (Caddy's caddy-dns/cloudflare
 * module) needs Zone → Zone → Read and Zone → DNS → Edit for the zone of the remote-access name:
 * with a name, the token must be able to see that zone; without one, it must at least be active.
 * The token goes only to api.cloudflare.com.
 */
export async function verifyCloudflareToken(token: string, host: string | null): Promise<{ ok: boolean; message: string }> {
  try {
    if (host) {
      const labels = host.split(".");
      // notflix.home.example.co.uk → try example.co.uk, home.example.co.uk, … (shortest first).
      for (let i = labels.length - 2; i >= 0; i--) {
        const name = labels.slice(i).join(".");
        const { status, body } = await cf<Array<{ name: string; status?: string }>>(`/zones?name=${encodeURIComponent(name)}`, token);
        if (status === 401 || status === 403 || (body && body.success === false)) {
          return { ok: false, message: "Cloudflare rejected this token. Create one with Zone → Zone → Read and Zone → DNS → Edit for your zone." };
        }
        const zone = body?.result?.find((z) => z.name === name);
        if (zone) return { ok: true, message: `Cloudflare token works for the zone ${zone.name}.` };
      }
      return {
        ok: false,
        message: `This token cannot see a Cloudflare zone for ${host}. Give it Zone → Zone → Read and Zone → DNS → Edit for that zone (and check the name is in a zone you manage with Cloudflare).`,
      };
    }
    const { status, body } = await cf<{ status?: string }>("/user/tokens/verify", token);
    if (status === 200 && body?.success && body.result?.status === "active") return { ok: true, message: "Cloudflare token is active." };
    return { ok: false, message: "Cloudflare rejected this token (or it is not active)." };
  } catch (err) {
    return { ok: false, message: `Could not reach Cloudflare to check the token (${err instanceof Error ? err.message : "network error"}). Nothing was saved; try again.` };
  }
}
