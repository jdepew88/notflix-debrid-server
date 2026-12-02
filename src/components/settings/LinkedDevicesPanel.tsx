"use client";

import { useCallback, useEffect, useState } from "react";

interface DeviceRow {
  id: string;
  deviceName: string;
  platform: string;
  role: "owner" | "admin" | "user";
  via: "authentik" | "password" | "device";
  approvedBy: string;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}

const when = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
};

/**
 * Administrators: TVs and phones signed in with a code (device sign-in). Removing one signs it out;
 * it has to be approved again to come back.
 */
export function LinkedDevicesPanel() {
  const [devices, setDevices] = useState<DeviceRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/auth/devices", { credentials: "same-origin" }).catch(() => null);
    if (!res?.ok) {
      setError("Could not load linked devices.");
      return;
    }
    setDevices((await res.json()).devices);
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial fetch on mount
    void load();
  }, [load]);

  const remove = async (id: string) => {
    setError(null);
    const res = await fetch(`/api/auth/devices?id=${encodeURIComponent(id)}`, { method: "DELETE", credentials: "same-origin" }).catch(() => null);
    if (!res?.ok) setError("Could not remove that device.");
    await load();
  };

  return (
    <section className="rounded-panel bg-surface p-6 ring-1 ring-line" data-testid="linked-devices">
      <h2 className="mb-1 text-xl font-semibold">Linked devices</h2>
      <p className="mb-4 text-sm text-netflix-light-gray">TVs and phones signed in with a code. Remove one to sign it out.</p>
      {error && <p className="mb-3 text-sm text-red-300">{error}</p>}
      {devices === null ? (
        <p className="text-sm text-netflix-gray">Loading…</p>
      ) : devices.length === 0 ? (
        <p className="text-sm text-netflix-gray">No devices are linked.</p>
      ) : (
        <ul className="divide-y divide-white/10">
          {devices.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center justify-between gap-3 py-3" data-testid="linked-device">
              <div className="min-w-0">
                <p className="font-medium">
                  {d.deviceName}
                  {d.current && <span className="ml-2 text-xs text-netflix-gray">(this device)</span>}
                </p>
                <p className="text-xs text-netflix-gray">
                  Approved by {d.approvedBy}
                  {d.via === "authentik" ? " through authentik" : ""} · {d.role === "user" ? "viewer" : "administrator"} · last used {when(d.lastSeenAt)}
                </p>
              </div>
              <button type="button" onClick={() => void remove(d.id)} className="rounded border border-white/25 px-3 py-1.5 text-sm hover:border-white">
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
