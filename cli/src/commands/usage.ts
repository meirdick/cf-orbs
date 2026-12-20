// cf-orbs usage [--month YYYY-MM] [--orbs N] [--amp]: what this install used on Cloudflare in a month, a
// cost estimate at list price, and (with --amp) what Amp recorded for the threads that ran here.
// Read-only. Usage numbers come from Cloudflare analytics; every dollar figure is an estimate, never a bill.
import { flagBool, flagString } from "../args.js";
import { type CfAuth, cfAuth, listCfSnapshots } from "../cf-snapshots.js";
import { loadConfig } from "../config.js";
import type { Ctx } from "../context.js";
import { CliError, oneLine } from "../errors.js";
import { readState } from "../project.js";
import { fmtBytes, table } from "../ui.js";
import {
  ALLOWANCES,
  type AmpThread,
  allowanceCredit,
  type ContainerUse,
  containerCost,
  type DoUse,
  doCost,
  findInstallIds,
  foldContainers,
  foldDurableObjects,
  foldWorker,
  GqlError,
  type GqlResult,
  type InstallIds,
  monthRange,
  type OrbUse,
  PRICES,
  parseAmpUsage,
  queryDataset,
  threadOf,
  toUuid,
  type WorkerUse,
  workerCost,
} from "../usage.js";
import { makeWrangler } from "../wrangler.js";

const DEFAULT_ORBS = 10;
const LABEL = 'label(name: "orb")';

export interface Coverage {
  dataset: string;
  from: string;
  to: string;
  /** Cloudflare keeps this dataset this long; set when the month starts before that. */
  retentionDays?: number;
}

export interface AmpPart {
  /** Amp says self-hosted orb compute is free (amp usage). */
  selfHostedOrbsFree: boolean | undefined;
  threadsMatched: number;
  orbsWithoutAmpRow: number;
  ampOrbRuntimeHours: number;
  cloudflareOrbHours: number;
  recordedUsd: number;
  threads: (AmpThread & { cloudflareHours: number })[];
}

export interface UsageReport {
  ok: true;
  month: string;
  from: string;
  to: string;
  worker: string;
  pricesAsOf: string;
  coverage: Coverage[];
  cloudflare: {
    orbs: { count: number; use: ContainerUse; estimateUsd: ReturnType<typeof containerCost> };
    provider: { use: ContainerUse; estimateUsd: ReturnType<typeof containerCost> };
    durableObjects: { use: DoUse; estimateUsd: number };
    worker: { use: WorkerUse; estimateUsd: number };
    snapshots: { count: number; bytes: number; estimateUsd: 0; note: string } | null;
    /** gross list price of the above, no allowances, no plan fee */
    estimateUsd: number;
    /** most the account allowances could take off, if nothing else on the account used them */
    allowanceUpToUsd: number;
    perOrb: OrbUse[];
  };
  amp: AmpPart | null;
  notes: string[];
}

export async function usageCommand(ctx: Ctx): Promise<number> {
  const range = monthRange(flagString(ctx.args, "month"), ctx.now());
  if ("error" in range) throw new CliError(range.error, "pass --month YYYY-MM, for example --month 2026-11");
  const orbsFlag = flagString(ctx.args, "orbs");
  const showOrbs = orbsFlag === "all" ? Number.POSITIVE_INFINITY : Number(orbsFlag ?? DEFAULT_ORBS);
  if (!Number.isInteger(showOrbs) && showOrbs !== Number.POSITIVE_INFINITY)
    throw new CliError(`--orbs ${orbsFlag} is not a number`, "pass --orbs <N> or --orbs all");

  const state = await readState(ctx.paths);
  let worker = state.workerName;
  try {
    worker = (await loadConfig(ctx.paths.config)).name;
  } catch {}
  if (!worker)
    throw new CliError(
      `no cf-orbs project in ${ctx.paths.dir}`,
      "run in the project dir or pass --dir <project dir>",
    );

  const w = makeWrangler(ctx.run, { accountId: state.accountId });
  const auth = await cfAuth(w, ctx.env, state.accountId);
  if ("error" in auth)
    throw new CliError(
      `cannot read Cloudflare analytics: ${auth.error}`,
      "run npx wrangler login, or set CLOUDFLARE_API_TOKEN (Account Analytics Read, Containers Read, Workers Scripts Read)",
    );

  ctx.ui.step(`cf-orbs: reading Cloudflare analytics for ${worker}, ${range.month}`);
  let ids: InstallIds;
  try {
    ids = await findInstallIds(ctx.fetch, auth, worker);
  } catch (e) {
    throw new CliError(
      `cannot list the Worker's container apps and Durable Objects: ${oneLine(errText(e))}`,
      "run npx wrangler login again, or use an API token with Containers Read and Workers Scripts Read",
    );
  }
  if (!ids.orbApp && !ids.namespaces.orbSession)
    throw new CliError(
      `the account has no container app ${worker}-orbsession`,
      "check the account (CLOUDFLARE_ACCOUNT_ID) and the Worker name in cf-orbs.config.jsonc",
    );

  const span = { from: range.start, to: range.end };
  const apps = [ids.orbApp, ids.providerApp].filter((x): x is string => Boolean(x)).map(toUuid);
  const nsIds = Object.values(ids.namespaces).filter((x): x is string => Boolean(x));
  const q = (dataset: string, selection: string, filter: Record<string, unknown>) =>
    queryDataset(ctx.fetch, auth, dataset, selection, filter, span, ctx.now()).catch((e) => {
      throw gqlFailure(dataset, e);
    });
  const empty: GqlResult = { rows: [], from: range.start, to: range.end };
  const [cu, cm, dp, di, wk] = await Promise.all([
    apps.length
      ? q(
          "containersUsageAdaptiveGroups",
          `sum { allocatedMemory allocatedDisk cpuTimeSec txBytes } dimensions { applicationId ${LABEL} }`,
          { applicationId_in: apps },
        )
      : empty,
    apps.length
      ? q(
          "containersMetricsAdaptiveGroups",
          `sum { containerUptime } dimensions { applicationId ${LABEL} }`,
          {
            applicationId_in: apps,
          },
        )
      : empty,
    nsIds.length
      ? q("durableObjectsPeriodicGroups", "sum { duration rowsRead rowsWritten }", { namespaceId_in: nsIds })
      : empty,
    nsIds.length
      ? q("durableObjectsInvocationsAdaptiveGroups", "sum { requests }", { namespaceId_in: nsIds })
      : empty,
    q("workersInvocationsAdaptive", "sum { requests cpuTimeUs }", { scriptName: worker }),
  ]);

  const c = foldContainers(cu.rows, cm.rows, ids);
  const d = foldDurableObjects(dp.rows, di.rows);
  const wu = foldWorker(wk.rows);
  const snapshots = await snapshotPart(ctx, auth, ids);
  const both = sumUse(c.orbTotal, c.provider);
  const orbCost = containerCost(c.orbTotal);
  const provCost = containerCost(c.provider);
  const doUsd = doCost(d);
  const wUsd = workerCost(wu);

  const coverage = [
    cov("containers", cu),
    cov("container uptime", cm),
    cov("Durable Objects", dp),
    cov("Durable Object requests", di),
    cov("Worker", wk),
  ];
  const amp = flagBool(ctx.args, "amp") ? await ampPart(ctx, range, c.orbs) : null;

  const report: UsageReport = {
    ok: true,
    month: range.month,
    from: range.start.toISOString(),
    to: range.end.toISOString(),
    worker,
    pricesAsOf: PRICES.asOf,
    coverage,
    cloudflare: {
      orbs: { count: c.orbs.length, use: c.orbTotal, estimateUsd: orbCost },
      provider: { use: c.provider, estimateUsd: provCost },
      durableObjects: { use: d, estimateUsd: doUsd },
      worker: { use: wu, estimateUsd: wUsd },
      snapshots,
      estimateUsd: orbCost.total + provCost.total + doUsd + wUsd,
      allowanceUpToUsd: allowanceCredit(both, d, wu),
      perOrb: c.orbs,
    },
    amp,
    notes: notes(coverage, c.unlabeled),
  };
  ctx.ui.result(report);
  for (const l of renderUsage(report, showOrbs)) ctx.ui.out(l);
  return 0;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function gqlFailure(dataset: string, e: unknown): CliError {
  const msg = oneLine(errText(e));
  if (e instanceof GqlError && (e.status === 401 || e.status === 403 || /not authori[sz]ed|authz/i.test(msg)))
    return new CliError(
      `the Cloudflare login cannot read analytics (${dataset}: ${msg})`,
      "run npx wrangler login again, or set CLOUDFLARE_API_TOKEN with Account Analytics Read",
    );
  return new CliError(`Cloudflare analytics query ${dataset} failed: ${msg}`, "run the command again later");
}

function cov(dataset: string, r: GqlResult): Coverage {
  const out: Coverage = { dataset, from: r.from.toISOString(), to: r.to.toISOString() };
  if (r.retentionMs !== undefined) out.retentionDays = Math.round(r.retentionMs / 86_400_000);
  return out;
}

function sumUse(a: ContainerUse, b: ContainerUse): ContainerUse {
  return {
    memoryGibSeconds: a.memoryGibSeconds + b.memoryGibSeconds,
    diskGbSeconds: a.diskGbSeconds + b.diskGbSeconds,
    cpuSeconds: a.cpuSeconds + b.cpuSeconds,
    egressBytes: a.egressBytes + b.egressBytes,
    uptimeHours: a.uptimeHours + b.uptimeHours,
  };
}

async function snapshotPart(
  ctx: Ctx,
  auth: CfAuth,
  ids: InstallIds,
): Promise<UsageReport["cloudflare"]["snapshots"]> {
  try {
    const all = await listCfSnapshots(ctx.fetch, auth);
    let count = 0;
    let bytes = 0;
    for (const s of all.values()) {
      if (!ids.orbApp || (s.applicationId ?? "").replace(/-/g, "").toLowerCase() !== ids.orbApp) continue;
      count++;
      bytes += s.bytes;
    }
    return {
      count,
      bytes,
      estimateUsd: 0,
      note: "kept now, not per month; no charge during the snapshot beta",
    };
  } catch (e) {
    ctx.ui.warn(`cf-orbs: could not list snapshots (${oneLine(errText(e))}); snapshot size left out`);
    return null;
  }
}

async function ampPart(ctx: Ctx, range: { start: Date; end: Date }, orbs: OrbUse[]): Promise<AmpPart | null> {
  const r = await ctx.run(
    "amp",
    ["usage", "--details", "--start", range.start.toISOString(), "--end", range.end.toISOString()],
    { timeoutMs: 120_000 },
  );
  if (r.code !== 0) {
    ctx.ui.warn(
      `cf-orbs: amp usage failed (exit ${r.code}); Amp part left out. Install the amp CLI and run amp login on this machine`,
    );
    return null;
  }
  const parsed = parseAmpUsage(r.stdout);
  const threads: AmpPart["threads"] = [];
  let missing = 0;
  let cfHours = 0;
  for (const o of orbs) {
    const t = threadOf(o.orbId);
    const row = t ? parsed.threads.get(t) : undefined;
    if (!row) {
      missing++;
      continue;
    }
    cfHours += o.uptimeHours;
    threads.push({ ...row, cloudflareHours: o.uptimeHours });
  }
  return {
    selfHostedOrbsFree: parsed.selfHostedFree,
    threadsMatched: threads.length,
    orbsWithoutAmpRow: missing,
    ampOrbRuntimeHours: threads.reduce((s, t) => s + t.orbRuntimeHours, 0),
    cloudflareOrbHours: cfHours,
    recordedUsd: threads.reduce((s, t) => s + t.recordedUsd, 0),
    threads,
  };
}

function notes(coverage: Coverage[], unlabeled: ContainerUse): string[] {
  const out: string[] = [];
  for (const c of coverage)
    if (c.retentionDays !== undefined)
      out.push(
        `${c.dataset}: Cloudflare keeps about ${c.retentionDays} days of this data; the figures start at ${c.from}, not at the start of the month.`,
      );
  if (unlabeled.memoryGibSeconds > 0)
    out.push(
      "Some orb container usage has no orb label (bench or prewarm containers, or orbs started by older code); it is in the orb total, not in the per-orb list.",
    );
  return out;
}

const usd = (n: number) => (n >= 100 ? `$${n.toFixed(0)}` : `$${n.toFixed(2)}`);
const h = (n: number) => (n >= 100 ? n.toFixed(0) : n.toFixed(1));
const day = (iso: string) => iso.replace(/:\d\d\.\d{3}Z$/, "Z").replace("T", " ");

function useLine(u: ContainerUse): string {
  return [
    `${h(u.uptimeHours)} h up`,
    `${h(u.memoryGibSeconds / 3600)} GiB-h memory`,
    `${h(u.diskGbSeconds / 3600)} GB-h disk`,
    `${h(u.cpuSeconds / 3600)} vCPU-h CPU`,
    `${fmtBytes(u.egressBytes)} out`,
  ].join(", ");
}

export function renderUsage(r: UsageReport, showOrbs: number): string[] {
  const cf = r.cloudflare;
  const L: string[] = [];
  L.push(`cf-orbs usage for ${r.month}: ${day(r.from)} to ${day(r.to)}, Worker ${r.worker}`);
  L.push(
    `Usage is from Cloudflare analytics (actual). Every $ is an estimate at Cloudflare list price (${r.pricesAsOf}), not a bill.`,
  );
  for (const n of r.notes) L.push(`note: ${n}`);
  L.push("");
  const rows: string[][] = [
    [`orb containers (${cf.orbs.count} orbs)`, useLine(cf.orbs.use), usd(cf.orbs.estimateUsd.total)],
    ["provider container", useLine(cf.provider.use), usd(cf.provider.estimateUsd.total)],
    [
      "Durable Objects",
      `${cf.durableObjects.use.requests.toLocaleString("en-US")} requests, ${Math.round(cf.durableObjects.use.gbSeconds).toLocaleString("en-US")} GB-s, ${cf.durableObjects.use.rowsWritten.toLocaleString("en-US")} rows written`,
      usd(cf.durableObjects.estimateUsd),
    ],
    [
      "Worker",
      `${cf.worker.use.requests.toLocaleString("en-US")} requests, ${Math.round(cf.worker.use.cpuMs / 1000).toLocaleString("en-US")} CPU s`,
      usd(cf.worker.estimateUsd),
    ],
    cf.snapshots
      ? [
          "snapshots (kept now)",
          `${cf.snapshots.count} snapshots, ${fmtBytes(cf.snapshots.bytes)}`,
          "$0 (beta: no charge)",
        ]
      : ["snapshots", "could not list", "-"],
    ["total, list price", "", usd(cf.estimateUsd)],
  ];
  L.push(table(["Cloudflare", "usage", "estimate"], rows));
  const oc = cf.orbs.estimateUsd;
  L.push(
    `Orbs by part: memory ${usd(oc.memory)}, CPU ${usd(oc.cpu)}, disk ${usd(oc.disk)}, egress ${usd(oc.egress)}. Memory and disk are billed for the whole time a container runs.`,
  );
  L.push(
    `Not subtracted: the Workers Paid allowances (${ALLOWANCES.memoryGibHours} GiB-h memory, ${ALLOWANCES.vcpuMinutes} vCPU-min, ${ALLOWANCES.diskGbHours} GB-h disk, ...) are shared by every app on the account. If nothing else used them, they would take off at most ${usd(cf.allowanceUpToUsd)}. The $5/month plan fee is not in the total.`,
  );
  L.push(
    "Not in the estimate: image storage (no published price), Workers Logs, egress outside North America and Europe (priced higher), Durable Object storage.",
  );

  if (cf.perOrb.length > 0 && showOrbs > 0) {
    L.push("");
    const shown = cf.perOrb.slice(0, showOrbs);
    L.push(
      table(
        ["orb", "hours up", "GiB-h memory", "vCPU-h CPU", "estimate"],
        shown.map((o) => [
          o.orbId,
          h(o.uptimeHours),
          h(o.memoryGibSeconds / 3600),
          h(o.cpuSeconds / 3600),
          usd(o.estimateUsd),
        ]),
      ),
    );
    if (cf.perOrb.length > shown.length)
      L.push(`... ${cf.perOrb.length - shown.length} more orbs (--orbs all, or --json)`);
  }

  L.push("");
  L.push("Amp");
  L.push(
    '  Self-hosted orb compute: $0. amp usage says "Self-hosted orbs: free." Model and tool use in these threads is billed by Amp as with any orb.',
  );
  if (r.amp) {
    const a = r.amp;
    if (a.selfHostedOrbsFree === false)
      L.push("  warning: amp usage no longer says self-hosted orbs are free. Check ampcode.com pricing.");
    L.push(
      `  Threads that ran on this provider: ${a.threadsMatched} in amp usage (${a.orbsWithoutAmpRow} orb(s) had no row there).`,
    );
    L.push(
      `  Amp recorded cost of those threads: ${usd(a.recordedUsd)} (actual, from amp usage: models and tools, not orb compute).`,
    );
    L.push(
      `  Orb runtime: Amp counts ${h(a.ampOrbRuntimeHours)} h, Cloudflare ran these orbs ${h(a.cloudflareOrbHours)} h.`,
    );
  } else
    L.push("  Run with --amp to add Amp's recorded cost for these threads (needs the amp CLI, logged in).");
  return L;
}
