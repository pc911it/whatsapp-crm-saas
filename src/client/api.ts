export class ApiError extends Error {
  constructor(public status: number, message: string, public data: any) {
    super(message);
  }
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? `Request failed (${res.status})`, data);
  return data as T;
}

export interface Me {
  user: { id: string; email: string; fullName: string; isPlatformAdmin: boolean };
  company: { id: string; name: string; industry: string; plan: string; plan_status: string; trial_ends_at: string };
  companies: Array<{ id: string; name: string; role: string }>;
  role: string;
  planStatus: string;
  billingActive: boolean;
  capabilities: string[];
  departmentIds: string[];
  plan: { name: string; limits: Record<string, number> };
  pack: any;
}
