import { AuthShell } from "@/components/auth/AuthShell";

/**
 * Shown instead of the password form where authentik is the only sign-in, e.g. to someone who opened
 * the server by its LAN or VPN address, which has no authentik in front of it. Sends them to the
 * address that does. Apps use "Sign in with your phone" (device sign-in) instead.
 */
export function AuthentikSignIn({ url }: { url: string | null }) {
  return (
    <AuthShell>
      <h1 className="mb-5 text-3xl font-bold">Sign in</h1>
      {url ? (
        <>
          <p className="mb-6 text-netflix-light-gray" data-testid="authentik-only">
            This Notflix server signs in through authentik. Continue to its web address to sign in.
          </p>
          <a
            href={`${url}/profiles`}
            className="flex w-full items-center justify-center rounded-md bg-netflix-red py-3 font-semibold text-white transition hover:bg-netflix-red-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            data-testid="authentik-continue"
          >
            Continue to sign-in
          </a>
          <p className="mt-6 text-sm text-netflix-gray">On a TV, phone or tablet app, choose “Sign in with your phone” or “Sign in with your browser”.</p>
        </>
      ) : (
        <p role="alert" className="rounded-md bg-amber-500/90 px-4 py-3 text-sm font-medium text-black" data-testid="authentik-unavailable">
          Sign-in isn&apos;t available yet. The server owner needs to finish setting up authentik sign-in.
        </p>
      )}
    </AuthShell>
  );
}
