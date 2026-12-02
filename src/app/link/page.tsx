"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Check, MonitorSmartphone, X } from "lucide-react";
import { NotflixWordmark } from "@/components/brand/Logo";

/**
 * Device sign-in approval (lib/device-auth.ts). A TV or phone shows a code and this address; the person
 * opens it (through authentik, so they are already signed in), checks the device name and approves.
 * The device then signs itself in. Nothing typed here is a password.
 */
export default function LinkPage() {
  return (
    <Suspense fallback={null}>
      <LinkScreen />
    </Suspense>
  );
}

type Found = { userCode: string; deviceName: string; platform: string };
type Phase = { kind: "enter" } | { kind: "checking" } | { kind: "confirm"; found: Found } | { kind: "done"; approved: boolean; deviceName: string };

const CODE_RE = /^[A-Za-z]{4}-?[A-Za-z]{4}$/;

function LinkScreen() {
  const params = useSearchParams();
  const [code, setCode] = useState(params.get("code") ?? "");
  const [phase, setPhase] = useState<Phase>({ kind: "enter" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const lookUp = useCallback(async (value: string) => {
    setError(null);
    if (!CODE_RE.test(value.trim())) {
      setError("Enter the 8-letter code shown on your TV or phone.");
      return;
    }
    setPhase({ kind: "checking" });
    try {
      const res = await fetch(`/api/auth/device/approve?code=${encodeURIComponent(value.trim())}`, { credentials: "same-origin" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error ?? "That code isn't valid or has expired.");
        setPhase({ kind: "enter" });
        return;
      }
      setPhase({ kind: "confirm", found: data.request });
    } catch {
      setError("Could not reach Notflix. Check your connection.");
      setPhase({ kind: "enter" });
    }
  }, []);

  useEffect(() => {
    const initial = params.get("code");
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one lookup for the code in the link
    if (initial && CODE_RE.test(initial.trim())) void lookUp(initial);
  }, [params, lookUp]);

  const decide = async (approve: boolean) => {
    if (phase.kind !== "confirm") return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/device/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ code: phase.found.userCode, approve }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error ?? "Could not finish. Start again on your device.");
        setPhase({ kind: "enter" });
        return;
      }
      setPhase({ kind: "done", approved: approve, deviceName: phase.found.deviceName });
    } catch {
      setError("Could not reach Notflix. Check your connection.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col bg-canvas">
      <header className="px-5 py-5 md:px-12 md:py-7">
        <NotflixWordmark title="Notflix" className="h-7 w-auto md:h-8" />
      </header>
      <main className="flex flex-1 items-start justify-center px-4 pt-6 md:pt-16">
        <div className="w-full max-w-md rounded-panel bg-surface p-6 ring-1 ring-line" data-testid="link-device">
          <div className="mb-4 flex items-center gap-3">
            <MonitorSmartphone className="h-7 w-7 text-ink-2" aria-hidden />
            <h1 className="text-2xl font-semibold">Sign in a TV or phone</h1>
          </div>

          {phase.kind === "done" ? (
            <div data-testid="link-done">
              <p className="text-lg">{phase.approved ? `${phase.deviceName} is signing in.` : `You declined ${phase.deviceName}.`}</p>
              <p className="mt-2 text-sm text-ink-3">{phase.approved ? "It continues to the profile picker by itself. You can close this page." : "Nothing was signed in."}</p>
            </div>
          ) : phase.kind === "confirm" ? (
            <div data-testid="link-confirm">
              <p className="text-sm text-ink-3">Code {phase.found.userCode}</p>
              <p className="mt-2 text-lg">
                Sign in <span className="font-semibold">{phase.found.deviceName}</span> to Notflix as you?
              </p>
              <p className="mt-2 text-sm text-ink-3">Only approve a code you see on your own screen right now.</p>
              <div className="mt-6 flex gap-3">
                <button
                  type="button"
                  autoFocus
                  disabled={busy}
                  onClick={() => void decide(true)}
                  data-testid="link-approve"
                  className="focus-ring inline-flex items-center gap-2 rounded bg-white px-6 py-2.5 font-semibold text-black hover:bg-white/85 disabled:opacity-60"
                >
                  <Check className="h-4 w-4" aria-hidden /> Approve
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void decide(false)}
                  data-testid="link-decline"
                  className="focus-ring inline-flex items-center gap-2 rounded border border-white/30 px-6 py-2.5 hover:bg-white/10 disabled:opacity-60"
                >
                  <X className="h-4 w-4" aria-hidden /> Decline
                </button>
              </div>
            </div>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void lookUp(code);
              }}
            >
              <label htmlFor="link-code" className="block text-sm text-ink-3">
                Enter the code shown on your TV or phone
              </label>
              <input
                id="link-code"
                value={code}
                autoFocus
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                maxLength={9}
                onChange={(e) => setCode(e.target.value.toUpperCase())}
                placeholder="ABCD-EFGH"
                data-testid="link-code"
                className="mt-2 w-full rounded-md bg-[#2a2a2a] px-4 py-3 text-center text-2xl tracking-[0.3em] text-white ring-1 ring-white/10 focus:outline-none focus:ring-2 focus:ring-white/60"
              />
              <button
                type="submit"
                disabled={phase.kind === "checking"}
                data-testid="link-continue"
                className="focus-ring mt-4 w-full rounded bg-white px-6 py-2.5 font-semibold text-black hover:bg-white/85 disabled:opacity-60"
              >
                {phase.kind === "checking" ? "Checking…" : "Continue"}
              </button>
            </form>
          )}

          {error && (
            <p role="alert" className="mt-4 rounded bg-red-500/10 px-3 py-2 text-sm text-red-300 ring-1 ring-red-500/30" data-testid="link-error">
              {error}
            </p>
          )}
        </div>
      </main>
    </div>
  );
}
