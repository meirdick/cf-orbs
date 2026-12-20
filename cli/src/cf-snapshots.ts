// Cloudflare's snapshot API (changelog 2026-12-08):
//   GET    /accounts/<id>/containers/snapshots?per_page=1000&page_token=…   (Containers Read)
//   DELETE /accounts/<id>/containers/snapshots/<snapshot id>                 (Containers Write)
// Docs: https://developers.cloudflare.com/containers/guides/snapshots/#manage-snapshots
// Auth: CLOUDFLARE_API_TOKEN, else the token of the wrangler login (`wrangler auth token --json`). A wrangler
// OAuth login has the containers (write) scope. The token is registered for redaction and never printed.
// Snapshots are incremental: each one names its parent, and Cloudflare refuses to delete a parent while a
// child exists (409 SNAPSHOT_HAS_CHILDREN). So prune deletes children first and never a parent of a kept one.
import type { Fetch } from "./api.js";
import { registerSecret } from "./errors.js";
import { parseWhoami, type Wrangler } from "./wrangler.js";

export const CF_API = "https://api.cloudflare.com/client/v4";

export interface CfAuth {
  token: string;
  accountId: string;
}

export interface CfSnapshot {
  id: string;
  parentId?: string;
  applicationId?: string;
  imageRef?: string;
  bytes: number;
  createdAt?: string;
}

export type DeleteOutcome =
  | { kind: "deleted"; bytes?: number }
  | { kind: "pending" }
  | { kind: "gone" }
  | { kind: "has-children"; childIds: string[] }
  | { kind: "in-use"; expiresAt?: string }
  | { kind: "error"; status: number; message: string };

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});

/** API token and account id, or a one-line reason why there are none. */
export async function cfAuth(
  w: Wrangler,
  env: NodeJS.ProcessEnv,
  accountId: string | undefined,
): Promise<CfAuth | { error: string }> {
  let token = env.CLOUDFLARE_API_TOKEN?.trim() || undefined;
  if (!token) {
    const r = await w.run(["auth", "token", "--json"], { timeoutMs: 30_000 });
    if (r.code !== 0) return { error: "wrangler auth token failed (not logged in?)" };
    const j = obj(parseJsonObject(r.stdout));
    // OAuth login or API token: {type, token}. A global API key ({key, email}) is not a bearer token.
    if (typeof j.token === "string" && j.token !== "") token = j.token;
    else return { error: "the wrangler login gives no API token (global API key?)" };
  }
  registerSecret(token);
  let account = accountId ?? (env.CLOUDFLARE_ACCOUNT_ID?.trim() || undefined);
  if (!account) {
    const who = parseWhoami((await w.run(["whoami", "--json"], { timeoutMs: 30_000 })).stdout);
    if (who.accounts.length === 1) account = who.accounts[0]?.id;
  }
  if (!account)
    return { error: "no account id (set accountId in .cf-orbs/state.json or CLOUDFLARE_ACCOUNT_ID)" };
  return { token, accountId: account };
}

function parseJsonObject(s: string): unknown {
  const i = s.indexOf("{");
  if (i === -1) return undefined;
  try {
    return JSON.parse(s.slice(i));
  } catch {
    return undefined;
  }
}

const base = (a: CfAuth) => `${CF_API}/accounts/${encodeURIComponent(a.accountId)}/containers/snapshots`;
const headers = (a: CfAuth) => ({ authorization: `Bearer ${a.token}` });

async function readJson(r: Response): Promise<Obj> {
  try {
    return obj(await r.json());
  } catch {
    return {};
  }
}

function firstError(b: Obj): { code?: string; message: string; extra: Obj } {
  const e = obj(Array.isArray(b.errors) ? b.errors[0] : undefined);
  const code = typeof e.code === "string" ? e.code : typeof e.code === "number" ? String(e.code) : undefined;
  const message = typeof e.message === "string" ? e.message : "";
  return { code, message, extra: e };
}

/** Every snapshot in the account, newest first per application. Throws on an HTTP error (status in message). */
export async function listCfSnapshots(f: Fetch, a: CfAuth): Promise<Map<string, CfSnapshot>> {
  const out = new Map<string, CfSnapshot>();
  let pageToken: string | undefined;
  for (let page = 0; page < 1000; page++) {
    const q = new URLSearchParams({ per_page: "1000" });
    if (pageToken) q.set("page_token", pageToken);
    const r = await f(`${base(a)}?${q}`, { headers: headers(a) });
    const b = await readJson(r);
    if (!r.ok || b.success === false) {
      const e = firstError(b);
      throw new Error(`HTTP ${r.status}${e.message ? `: ${e.message}` : ""}`);
    }
    const rows = Array.isArray(b.result) ? b.result.map(obj) : [];
    for (const s of rows) {
      if (typeof s.id !== "string") continue;
      out.set(s.id, {
        id: s.id,
        parentId: typeof s.parent_snapshot_id === "string" ? s.parent_snapshot_id : undefined,
        applicationId: typeof s.application_id === "string" ? s.application_id : undefined,
        imageRef: typeof s.image_ref === "string" ? s.image_ref : undefined,
        bytes: Number(s.blob_size_bytes) || 0,
        createdAt: typeof s.created_at === "string" ? s.created_at : undefined,
      });
    }
    const next = obj(b.result_info).next_page_token;
    pageToken = typeof next === "string" && next !== "" ? next : undefined;
    if (!pageToken || rows.length === 0) break;
  }
  return out;
}

/** One DELETE. 200 deleted, 202 pending (repeat to check), 404 gone, 409 has children or in use. */
export async function deleteCfSnapshot(f: Fetch, a: CfAuth, id: string): Promise<DeleteOutcome> {
  const r = await f(`${base(a)}/${encodeURIComponent(id)}`, { method: "DELETE", headers: headers(a) });
  const b = await readJson(r);
  if (r.status === 200) {
    const n = Number(obj(b.result).bytes_reclaimed);
    return Number.isFinite(n) ? { kind: "deleted", bytes: n } : { kind: "deleted" };
  }
  if (r.status === 202) return { kind: "pending" };
  if (r.status === 404) return { kind: "gone" };
  const e = firstError(b);
  if (r.status === 409) {
    // Seen live 2026-12-19: errors[0] is {code: 1000, message: "<JSON>"}, and the JSON holds
    // {error: "SNAPSHOT_HAS_CHILDREN", details: {child_ids: [...]}}. The docs show the fields on the error.
    const inner = obj(parseJsonObject(e.message));
    const meta = { ...obj(e.extra.meta), ...e.extra, ...obj(inner.details), ...inner };
    const code = [e.code, inner.error, e.message].filter((x) => typeof x === "string").join(" ");
    if (/IN_USE|in use/i.test(code)) {
      const at = meta.expires_at;
      return typeof at === "string" ? { kind: "in-use", expiresAt: at } : { kind: "in-use" };
    }
    const kids = Array.isArray(meta.child_ids)
      ? meta.child_ids.filter((x): x is string => typeof x === "string")
      : [];
    return { kind: "has-children", childIds: kids };
  }
  return { kind: "error", status: r.status, message: e.message || `HTTP ${r.status}` };
}

/**
 * Pure: split candidates by what the snapshot list says.
 * - gone: Cloudflare no longer has it (expired or deleted before).
 * - blocked: a snapshot that is not a candidate builds on it (directly or further down), so it cannot go.
 * - order: the rest, children before parents.
 */
export function planCfDeletes(
  candidates: string[],
  all: ReadonlyMap<string, CfSnapshot>,
): { order: string[]; gone: string[]; blocked: string[] } {
  const want = new Set(candidates);
  const children = new Map<string, string[]>();
  for (const s of all.values()) {
    if (!s.parentId) continue;
    const l = children.get(s.parentId) ?? [];
    l.push(s.id);
    children.set(s.parentId, l);
  }
  const gone = candidates.filter((id) => !all.has(id));
  // blocked: has a descendant that is not a candidate.
  const memo = new Map<string, boolean>();
  const keepsDescendant = (id: string, seen: Set<string>): boolean => {
    const m = memo.get(id);
    if (m !== undefined) return m;
    if (seen.has(id)) return false;
    seen.add(id);
    let r = false;
    for (const c of children.get(id) ?? []) {
      if (!want.has(c) || keepsDescendant(c, seen)) {
        r = true;
        break;
      }
    }
    memo.set(id, r);
    return r;
  };
  const blocked: string[] = [];
  const ok: string[] = [];
  for (const id of candidates) {
    if (!all.has(id)) continue;
    if (keepsDescendant(id, new Set())) blocked.push(id);
    else ok.push(id);
  }
  const depth = (id: string): number => {
    let d = 0;
    let p = all.get(id)?.parentId;
    const seen = new Set<string>([id]);
    while (p && all.has(p) && !seen.has(p)) {
      seen.add(p);
      d++;
      p = all.get(p)?.parentId;
    }
    return d;
  };
  const order = ok
    .map((id) => [id, depth(id)] as const)
    .sort((x, y) => y[1] - x[1])
    .map(([id]) => id);
  return { order, gone, blocked };
}
