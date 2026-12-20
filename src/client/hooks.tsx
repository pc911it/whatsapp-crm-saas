import { useCallback, useEffect, useState } from "react";
import { api } from "./api.ts";

export function useLoad<T>(path: string | null, deps: unknown[] = []): [T | null, () => void, string] {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    if (!path) return;
    api<T>("GET", path).then((d) => { setData(d); setError(""); }).catch((e) => setError(e.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, ...deps]);
  useEffect(load, [load]);
  return [data, load, error];
}

export const chip = (ch: string) => <span className={`chip ${ch === "sms" ? "sms" : "wa"}`}>{ch === "sms" ? "SMS" : "WhatsApp"}</span>;

export const money = (cents: number) => `$${Math.round(cents / 100).toLocaleString()}`;
