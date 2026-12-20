// cf-orbs usage: what one install used on Cloudflare in a month, and a cost estimate at list price.
//
// Data (all read-only):
//   Cloudflare GraphQL Analytics API (https://developers.cloudflare.com/analytics/graphql-api/)
//     containersUsageAdaptiveGroups      allocated memory and disk (byte-seconds), CPU seconds, egress bytes.
//                                        Cloudflare: "used to compute usage queries for billing estimates in Dash".
//     containersMetricsAdaptiveGroups    container uptime (ms), for hours per orb.
//     durableObjectsPeriodicGroups       DO duration (GB-s), SQLite rows read and written.
//     durableObjectsInvocationsAdaptiveGroups  DO requests.
//     workersInvocationsAdaptive         Worker requests and CPU time.
//   Every orb container has the label orb=<ORB_ID> (spawn.ts), so the container datasets give usage per orb.
//   Container analytics go back about 32 days ("cannot request data older than 4w4d"); older data is gone.
//   Cloudflare's snapshot API: retained snapshot bytes now (not per month).
// A wrangler OAuth login can read all of this (account analytics need no extra scope); so can an API token
// with Account Analytics Read and Containers Read.
import type { Fetch } from "./api.js";
import type { CfAuth } from "./cf-snapshots.js";
import { CF_API } from "./cf-snapshots.js";

const GIB = 2 ** 30;
const GB = 1e9;
const DAY_MS = 86_400_000;

/**
 * Cloudflare list prices, Workers Paid, as published in 2026-12. Sources:
 * https://developers.cloudflare.com/containers/pricing/ (memory and disk billed on provisioned size, CPU on active use),
 * https://developers.cloudflare.com/durable-objects/platform/pricing/, https://developers.cloudflare.com/workers/platform/pricing/.
 */
export const PRICES = {
  asOf: "2026-12",
  memoryGibSecond: 0.0000025,
  vcpuSecond: 0.00002,
  diskGbSecond: 0.00000007,
  /** North America and Europe. Oceania, Korea, Taiwan: 0.05; elsewhere 0.04. */
  egressGb: 0.025,
  doRequestsPerMillion: 0.15,
  doDurationPerMillionGbSeconds: 12.5,
  doRowsReadPerMillion: 0.001,
  doRowsWrittenPerMillion: 1.0,
  workerRequestsPerMillion: 0.3,
  workerCpuPerMillionMs: 0.02,
  /** "Snapshots are available at no charge during the public beta." */
  snapshotGbMonth: 0,
} as const;

/** Included each month on Workers Paid, for the whole account (every app shares them). */
export const ALLOWANCES = {
  memoryGibHours: 25,
  vcpuMinutes: 375,
  diskGbHours: 200,
  egressGb: 1000,
  doRequests: 1_000_000,
  doGbSeconds: 400_000,
  doRowsRead: 25e9,
  doRowsWritten: 50e6,
  workerRequests: 10_000_000,
  workerCpuMs: 30_000_000,
} as const;

export interface Range {
  month: string;
  start: Date;
  /** exclusive */
  end: Date;
}

/** "2026-11" → [2026-11-01, 2026-12-01), end capped at now. undefined month = the current UTC month. */
export function monthRange(month: string | undefined, nowMs: number): Range | { error: string } {
  const now = new Date(nowMs);
  const m = month ?? `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const r = /^(\d{4})-(\d{2})$/.exec(m);
  const mm = r ? Number(r[2]) : 0;
  if (!r || mm < 1 || mm > 12) return { error: `--month ${m} is not YYYY-MM` };
  const start = new Date(Date.UTC(Number(r[1]), mm - 1, 1));
  if (start.getTime() > nowMs) return { error: `--month ${m} is in the future` };
  const end = new Date(Math.min(Date.UTC(Number(r[1]), mm, 1), nowMs));
  return { month: m, start, end };
}

/** "4w4d" / "7w1h1m18s" → ms, or undefined. */
export function parseSpan(s: string): number | undefined {
  const units: Record<string, number> = { w: 7 * DAY_MS, d: DAY_MS, h: 3600_000, m: 60_000, s: 1000 };
  const parts = [...s.matchAll(/(\d+)([wdhms])/g)];
  if (parts.length === 0 || parts.map((p) => p[0]).join("") !== s) return undefined;
  return parts.reduce((t, p) => t + Number(p[1]) * (units[p[2] as string] ?? 0), 0);
}

/** Retention from a GraphQL quota error: "cannot request data older than 4w4d, but …" → ms. */
export function retentionFromError(message: string): number | undefined {
  const m = /cannot request data older than (\S+?),/.exec(message);
  return m ? parseSpan(m[1] as string) : undefined;
}

/** 32 hex digits → 8-4-4-4-12; other ids as they are. GraphQL container datasets use the dashed form. */
export function toUuid(id: string): string {
  const h = id.replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(h)) return id;
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const undash = (id: string) => id.replace(/-/g, "").toLowerCase();

export interface InstallIds {
  worker: string;
  /** container application ids (32 hex) */
  orbApp?: string;
  providerApp?: string;
  /** Durable Object namespace ids */
  namespaces: { orbSession?: string; registry?: string; providerHost?: string };
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : []);
const num = (v: unknown): number => (typeof v === "number" ? v : Number(v) || 0);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

async function cfGet(f: Fetch, a: CfAuth, path: string): Promise<Obj> {
  const r = await f(`${CF_API}/accounts/${encodeURIComponent(a.accountId)}${path}`, {
    headers: { authorization: `Bearer ${a.token}` },
  });
  let b: Obj = {};
  try {
    b = obj(await r.json());
  } catch {}
  if (!r.ok || b.success === false) {
    const e = obj(arr(b.errors)[0]);
    throw new Error(`HTTP ${r.status}${str(e.message) ? `: ${str(e.message)}` : ""} (${path.split("?")[0]})`);
  }
  return b;
}

/** Container apps are <worker>-orbsession and <worker>-providerhost; DO namespaces belong to the script. */
export async function findInstallIds(f: Fetch, a: CfAuth, worker: string): Promise<InstallIds> {
  const ids: InstallIds = { worker, namespaces: {} };
  const ns = await cfGet(f, a, "/workers/durable_objects/namespaces?per_page=1000");
  for (const n of arr(ns.result)) {
    if (str(n.script) !== worker) continue;
    const id = str(n.id);
    if (!id) continue;
    if (n.class === "OrbSession") ids.namespaces.orbSession = id;
    else if (n.class === "Registry") ids.namespaces.registry = id;
    else if (n.class === "ProviderHost") ids.namespaces.providerHost = id;
  }
  const apps = await cfGet(f, a, "/containers/applications");
  for (const app of arr(apps.result)) {
    const id = str(app.id);
    if (!id) continue;
    if (app.name === `${worker}-orbsession`) ids.orbApp = undash(id);
    else if (app.name === `${worker}-providerhost`) ids.providerApp = undash(id);
  }
  return ids;
}

export interface GqlResult {
  rows: Obj[];
  /** range actually covered (clipped to the dataset's retention) */
  from: Date;
  to: Date;
  /** set when the start was clipped */
  retentionMs?: number;
}

/** A GraphQL input literal from plain data: { a: "x", b_in: ["y"] } → {a: "x", b_in: ["y"]}. */
export function gqlLiteral(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(gqlLiteral).join(", ")}]`;
  if (v && typeof v === "object")
    return `{${Object.entries(v as Obj)
      .map(([k, x]) => `${k}: ${gqlLiteral(x)}`)
      .join(", ")}}`;
  return JSON.stringify(v);
}

/**
 * Run one dataset query over [from, to). If Cloudflare refuses because the start is older than its retention,
 * run it again from the oldest time it keeps (plus 1 h of margin) and report the clipped range.
 */
export async function queryDataset(
  f: Fetch,
  a: CfAuth,
  dataset: string,
  selection: string,
  filter: Obj,
  range: { from: Date; to: Date },
  nowMs: number,
): Promise<GqlResult> {
  const run = async (from: Date) => {
    const fl = gqlLiteral({
      ...filter,
      datetime_geq: from.toISOString(),
      datetime_lt: range.to.toISOString(),
    });
    const query = `query($a: String!) { viewer { accounts(filter: {accountTag: $a}) { r: ${dataset}(limit: 10000, filter: ${fl}) { ${selection} } } } }`;
    const r = await f(`${CF_API}/graphql`, {
      method: "POST",
      headers: { authorization: `Bearer ${a.token}`, "content-type": "application/json" },
      body: JSON.stringify({ query, variables: { a: a.accountId } }),
    });
    let b: Obj = {};
    try {
      b = obj(await r.json());
    } catch {}
    const errs = arr(b.errors);
    if (errs.length > 0) throw new GqlError(str(errs[0]?.message) ?? "unknown GraphQL error", r.status);
    if (!r.ok) throw new GqlError(`HTTP ${r.status}`, r.status);
    const acc = arr(obj(obj(b.data).viewer).accounts)[0];
    return arr(obj(acc).r);
  };
  try {
    return { rows: await run(range.from), from: range.from, to: range.to };
  } catch (e) {
    const keep = e instanceof GqlError ? retentionFromError(e.message) : undefined;
    if (keep === undefined) throw e;
    const from = new Date(Math.max(range.from.getTime(), nowMs - keep + 3600_000));
    if (from >= range.to) return { rows: [], from: range.to, to: range.to, retentionMs: keep };
    return { rows: await run(from), from, to: range.to, retentionMs: keep };
  }
}

export class GqlError extends Error {
  constructor(
    message: string,
    readonly status = 200,
  ) {
    super(message);
  }
}

/** Usage of one container group (an orb, or the provider). Units as Cloudflare bills them. */
export interface ContainerUse {
  memoryGibSeconds: number;
  diskGbSeconds: number;
  cpuSeconds: number;
  egressBytes: number;
  uptimeHours: number;
}

const zeroUse = (): ContainerUse => ({
  memoryGibSeconds: 0,
  diskGbSeconds: 0,
  cpuSeconds: 0,
  egressBytes: 0,
  uptimeHours: 0,
});

function addUse(a: ContainerUse, b: ContainerUse): ContainerUse {
  return {
    memoryGibSeconds: a.memoryGibSeconds + b.memoryGibSeconds,
    diskGbSeconds: a.diskGbSeconds + b.diskGbSeconds,
    cpuSeconds: a.cpuSeconds + b.cpuSeconds,
    egressBytes: a.egressBytes + b.egressBytes,
    uptimeHours: a.uptimeHours + b.uptimeHours,
  };
}

/** List-price cost of container use, before any allowance. */
export function containerCost(u: ContainerUse): {
  memory: number;
  cpu: number;
  disk: number;
  egress: number;
  total: number;
} {
  const memory = u.memoryGibSeconds * PRICES.memoryGibSecond;
  const cpu = u.cpuSeconds * PRICES.vcpuSecond;
  const disk = u.diskGbSeconds * PRICES.diskGbSecond;
  const egress = (u.egressBytes / GB) * PRICES.egressGb;
  return { memory, cpu, disk, egress, total: memory + cpu + disk + egress };
}

export interface OrbUse extends ContainerUse {
  orbId: string;
  estimateUsd: number;
}

/** Fold usage rows (applicationId, label) and metrics rows (uptime) into orbs and the provider. */
export function foldContainers(
  usageRows: Obj[],
  metricRows: Obj[],
  ids: Pick<InstallIds, "orbApp" | "providerApp">,
): { orbs: OrbUse[]; orbTotal: ContainerUse; provider: ContainerUse; unlabeled: ContainerUse } {
  const orbApp = ids.orbApp ? undash(ids.orbApp) : undefined;
  const provApp = ids.providerApp ? undash(ids.providerApp) : undefined;
  const byOrb = new Map<string, ContainerUse>();
  let provider = zeroUse();
  let unlabeled = zeroUse();
  const slot = (row: Obj): ((u: ContainerUse) => void) | undefined => {
    const d = obj(row.dimensions);
    const app = undash(str(d.applicationId) ?? "");
    const label = str(d.label) ?? "";
    if (app === provApp)
      return (u) => {
        provider = addUse(provider, u);
      };
    if (app !== orbApp) return undefined;
    if (!label)
      return (u) => {
        unlabeled = addUse(unlabeled, u);
      };
    return (u) => {
      byOrb.set(label, addUse(byOrb.get(label) ?? zeroUse(), u));
    };
  };
  for (const row of usageRows) {
    const s = obj(row.sum);
    slot(row)?.({
      ...zeroUse(),
      memoryGibSeconds: num(s.allocatedMemory) / GIB,
      diskGbSeconds: num(s.allocatedDisk) / GB,
      cpuSeconds: num(s.cpuTimeSec),
      egressBytes: num(s.txBytes),
    });
  }
  for (const row of metricRows) {
    slot(row)?.({ ...zeroUse(), uptimeHours: num(obj(row.sum).containerUptime) / 3600_000 });
  }
  const orbs = [...byOrb.entries()]
    .map(([orbId, u]) => ({ orbId, ...u, estimateUsd: containerCost(u).total }))
    .sort((x, y) => y.estimateUsd - x.estimateUsd);
  const orbTotal = [...byOrb.values(), unlabeled].reduce(addUse, zeroUse());
  return { orbs, orbTotal, provider, unlabeled };
}

export interface DoUse {
  requests: number;
  gbSeconds: number;
  rowsRead: number;
  rowsWritten: number;
}

export function foldDurableObjects(periodic: Obj[], invocations: Obj[]): DoUse {
  const u: DoUse = { requests: 0, gbSeconds: 0, rowsRead: 0, rowsWritten: 0 };
  for (const row of periodic) {
    const s = obj(row.sum);
    u.gbSeconds += num(s.duration);
    u.rowsRead += num(s.rowsRead);
    u.rowsWritten += num(s.rowsWritten);
  }
  for (const row of invocations) u.requests += num(obj(row.sum).requests);
  return u;
}

export function doCost(u: DoUse): number {
  return (
    (u.requests / 1e6) * PRICES.doRequestsPerMillion +
    (u.gbSeconds / 1e6) * PRICES.doDurationPerMillionGbSeconds +
    (u.rowsRead / 1e6) * PRICES.doRowsReadPerMillion +
    (u.rowsWritten / 1e6) * PRICES.doRowsWrittenPerMillion
  );
}

export interface WorkerUse {
  requests: number;
  cpuMs: number;
}

export function foldWorker(rows: Obj[]): WorkerUse {
  const u: WorkerUse = { requests: 0, cpuMs: 0 };
  for (const row of rows) {
    const s = obj(row.sum);
    u.requests += num(s.requests);
    u.cpuMs += num(s.cpuTimeUs) / 1000;
  }
  return u;
}

export function workerCost(u: WorkerUse): number {
  return (
    (u.requests / 1e6) * PRICES.workerRequestsPerMillion + (u.cpuMs / 1e6) * PRICES.workerCpuPerMillionMs
  );
}

/**
 * What the account allowances would take off if this install were the only user of the account. Only an upper
 * bound on the saving: other apps on the account use the same allowances.
 */
export function allowanceCredit(c: ContainerUse, d: DoUse, w: WorkerUse): number {
  const take = (used: number, free: number, price: number) => Math.min(used, free) * price;
  return (
    take(c.memoryGibSeconds, ALLOWANCES.memoryGibHours * 3600, PRICES.memoryGibSecond) +
    take(c.cpuSeconds, ALLOWANCES.vcpuMinutes * 60, PRICES.vcpuSecond) +
    take(c.diskGbSeconds, ALLOWANCES.diskGbHours * 3600, PRICES.diskGbSecond) +
    take(c.egressBytes / GB, ALLOWANCES.egressGb, PRICES.egressGb) +
    take(d.requests / 1e6, ALLOWANCES.doRequests / 1e6, PRICES.doRequestsPerMillion) +
    take(d.gbSeconds / 1e6, ALLOWANCES.doGbSeconds / 1e6, PRICES.doDurationPerMillionGbSeconds) +
    take(d.rowsRead / 1e6, ALLOWANCES.doRowsRead / 1e6, PRICES.doRowsReadPerMillion) +
    take(d.rowsWritten / 1e6, ALLOWANCES.doRowsWritten / 1e6, PRICES.doRowsWrittenPerMillion) +
    take(w.requests / 1e6, ALLOWANCES.workerRequests / 1e6, PRICES.workerRequestsPerMillion) +
    take(w.cpuMs / 1e6, ALLOWANCES.workerCpuMs / 1e6, PRICES.workerCpuPerMillionMs)
  );
}

/** One thread row of `amp usage --details`. Amp's own numbers (actual). */
export interface AmpThread {
  threadId: string;
  title: string;
  orbRuntimeHours: number;
  recordedUsd: number;
}

export interface AmpUsage {
  /** Amp's "How Usage Is Charged" list says "Self-hosted orbs: free." */
  selfHostedFree: boolean | undefined;
  threads: Map<string, AmpThread>;
}

/**
 * Parse the markdown of `amp usage --details` (Amp CLI 2026-12; no JSON output). Thread rows look like
 * `| <title> (T-<id>) | <tokens> | <orb runtime>h … | <included>h | $<covered> | $<paid> | $<total> |`.
 */
export function parseAmpUsage(md: string): AmpUsage {
  const threads = new Map<string, AmpThread>();
  for (const line of md.split("\n")) {
    const m =
      /^\| (.*) \((T-[0-9a-f-]+)\) \| [\d,]+ \| ([\d.]+)h[^|]* \| [^|]* \| [^|]* \| [^|]* \| \$([\d,.]+) \|\s*$/.exec(
        line,
      );
    if (!m) continue;
    const id = m[2] as string;
    threads.set(id, {
      threadId: id,
      title: (m[1] as string).trim(),
      orbRuntimeHours: Number(m[3]),
      recordedUsd: Number((m[4] as string).replace(/,/g, "")),
    });
  }
  const selfHostedFree = /^- Self-hosted orbs: free\.?\s*$/m.test(md)
    ? true
    : /Self-hosted orbs:/.test(md)
      ? false
      : undefined;
  return { selfHostedFree, threads };
}

/** amp-<thread uuid> → T-<thread uuid> */
export function threadOf(orbId: string): string | undefined {
  const m = /^amp-([0-9a-f-]{36})$/.exec(orbId);
  return m ? `T-${m[1]}` : undefined;
}
