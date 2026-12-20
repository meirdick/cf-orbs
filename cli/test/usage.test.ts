import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/args";
import { type UsageReport, usageCommand } from "../src/commands/usage";
import { makeCtx } from "../src/context";
import { projectPaths } from "../src/project";
import type { Ui } from "../src/ui";
import {
  allowanceCredit,
  containerCost,
  foldContainers,
  gqlLiteral,
  monthRange,
  parseAmpUsage,
  parseSpan,
  retentionFromError,
  threadOf,
  toUuid,
} from "../src/usage";
import type { RunResult } from "../src/wrangler";

// Made-up ids and numbers only.
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const ORB_APP = "aaaaaaaabbbbccccddddeeeeeeeeeeee";
const PROV_APP = "11111111222233334444555555555555";
const NS = { OrbSession: ORB_APP, ProviderHost: PROV_APP, Registry: "99999999888877776666555555555555" };
const NOW = Date.parse("2026-12-19T12:00:00Z");
const GIB = 2 ** 30;
const T1 = "01b00000-0000-7000-8000-000000000001";
const T2 = "01b00000-0000-7000-8000-000000000002";

describe("usage helpers", () => {
  it("monthRange: whole month, current month up to now, bad input", () => {
    expect(monthRange("2026-11", NOW)).toEqual({
      month: "2026-11",
      start: new Date("2026-11-01T00:00:00Z"),
      end: new Date("2026-12-01T00:00:00Z"),
    });
    const cur = monthRange(undefined, NOW);
    expect(cur).toMatchObject({ month: "2026-12", end: new Date(NOW) });
    expect(monthRange("2026-13", NOW)).toEqual({ error: "--month 2026-13 is not YYYY-MM" });
    expect(monthRange("2027-01", NOW)).toEqual({ error: "--month 2027-01 is in the future" });
  });

  it("reads Cloudflare's retention from a quota error", () => {
    expect(parseSpan("4w4d")).toBe(32 * 86_400_000);
    expect(parseSpan("1h30m")).toBe(90 * 60_000);
    expect(parseSpan("x")).toBeUndefined();
    expect(
      retentionFromError(
        'account "x" cannot request data older than 4w4d, but your query requests data from 7w1h ago',
      ),
    ).toBe(32 * 86_400_000);
    expect(retentionFromError("cannot request a time range wider than 4w4d")).toBeUndefined();
  });

  it("toUuid, threadOf, gqlLiteral", () => {
    expect(toUuid(ORB_APP)).toBe("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    expect(toUuid("not-hex")).toBe("not-hex");
    expect(threadOf(`amp-${T1}`)).toBe(`T-${T1}`);
    expect(threadOf("bench-1")).toBeUndefined();
    expect(gqlLiteral({ a: "x", b_in: ["y", "z"], n: 1 })).toBe('{a: "x", b_in: ["y", "z"], n: 1}');
  });

  it("container cost at list price; allowances are capped at the use", () => {
    const u = {
      memoryGibSeconds: 12 * 3600,
      diskGbSeconds: 20 * 3600,
      cpuSeconds: 3600,
      egressBytes: 2e9,
      uptimeHours: 1,
    };
    const c = containerCost(u);
    expect(c.memory).toBeCloseTo(0.108); // 12 GiB-h × $0.009
    expect(c.cpu).toBeCloseTo(0.072);
    expect(c.disk).toBeCloseTo(0.00504);
    expect(c.egress).toBeCloseTo(0.05);
    const w = { requests: 0, cpuMs: 0 };
    const d = { requests: 0, gbSeconds: 0, rowsRead: 0, rowsWritten: 0 };
    // Use below every allowance: the allowance could take off all of it.
    expect(allowanceCredit(u, d, w)).toBeCloseTo(c.total);
  });

  it("foldContainers splits orbs (by label), the provider and unlabeled use", () => {
    const row = (app: string, label: string, gib: number, cpu = 0) => ({
      dimensions: { applicationId: toUuid(app), label },
      sum: { allocatedMemory: gib * GIB * 3600, allocatedDisk: 0, cpuTimeSec: cpu, txBytes: 0 },
    });
    const r = foldContainers(
      [
        row(ORB_APP, `amp-${T1}`, 24),
        row(ORB_APP, `amp-${T2}`, 120),
        row(ORB_APP, "", 6),
        row(PROV_APP, "", 1),
        row("ffffffffffffffffffffffffffffffff", "other", 999),
      ],
      [
        {
          dimensions: { applicationId: toUuid(ORB_APP), label: `amp-${T2}` },
          sum: { containerUptime: 36e6 },
        },
      ],
      { orbApp: ORB_APP, providerApp: PROV_APP },
    );
    expect(r.orbs.map((o) => o.orbId)).toEqual([`amp-${T2}`, `amp-${T1}`]); // most costly first
    expect(r.orbs[0]?.uptimeHours).toBe(10);
    expect(r.orbTotal.memoryGibSeconds / 3600).toBe(150);
    expect(r.provider.memoryGibSeconds / 3600).toBe(1);
    expect(r.unlabeled.memoryGibSeconds / 3600).toBe(6);
  });

  it("parseAmpUsage reads thread rows and the self-hosted line", () => {
    const md = [
      "- Self-hosted orbs: free.",
      "| Thread | Tokens | Orb runtime | Included orb hours | Covered | Paid | Total |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
      `| Fix (the) bug (T-${T1}) | 1,000 | 2.5h | 0h | $1.20 | $0.00 | $1.20 |`,
      `| Docs (T-${T2}) | 5 | 17h (smaller than a1.small, 0.1×) | 1.5h | $0.02 | $0.00 | $1,000.02 |`,
    ].join("\n");
    const a = parseAmpUsage(md);
    expect(a.selfHostedFree).toBe(true);
    expect(a.threads.get(`T-${T1}`)).toEqual({
      threadId: `T-${T1}`,
      title: "Fix (the) bug",
      orbRuntimeHours: 2.5,
      recordedUsd: 1.2,
    });
    expect(a.threads.get(`T-${T2}`)?.recordedUsd).toBe(1000.02);
    expect(parseAmpUsage("- Self-hosted orbs: $0.10/h").selfHostedFree).toBe(false);
    expect(parseAmpUsage("").selfHostedFree).toBeUndefined();
  });
});

function captureUi(json = true): { ui: Ui; lines: string[]; results: unknown[] } {
  const lines: string[] = [];
  const results: unknown[] = [];
  const push = (l: string) => lines.push(l);
  return {
    lines,
    results,
    ui: {
      json,
      nonInteractive: true,
      step: push,
      warn: push,
      out: push,
      result: (v) => results.push(v),
      raw: () => {},
    },
  };
}

/** Fake Cloudflare API: REST lists and GraphQL. Container datasets refuse data older than 4w4d. */
function fakeCloudflare(opts: { gqlStatus?: number } = {}) {
  const queries: string[] = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/durable_objects/namespaces"))
      return json({
        success: true,
        result: [
          ...Object.entries(NS).map(([cls, id]) => ({ id, script: "cf-orbs", class: cls })),
          { id: "ffffffffffffffffffffffffffffffff", script: "other-app", class: "OrbSession" },
        ],
      });
    if (url.includes("/containers/applications"))
      return json({
        success: true,
        result: [
          { id: ORB_APP, name: "cf-orbs-orbsession" },
          { id: PROV_APP, name: "cf-orbs-providerhost" },
          { id: "ffffffffffffffffffffffffffffffff", name: "other-app-orbsession" },
        ],
      });
    if (url.includes("/containers/snapshots"))
      return json({
        success: true,
        result: [
          { id: "s1", application_id: ORB_APP, blob_size_bytes: 3e9 },
          { id: "s2", application_id: "ffffffffffffffffffffffffffffffff", blob_size_bytes: 9e9 },
        ],
        result_info: {},
      });
    if (url.endsWith("/graphql")) {
      if (opts.gqlStatus) return json({ errors: [{ message: "not authorized" }] }, opts.gqlStatus);
      const q = JSON.parse(String(init?.body)).query as string;
      queries.push(q);
      const from = /datetime_geq: "([^"]+)"/.exec(q)?.[1] ?? "";
      const containers = q.includes("containers");
      if (containers && Date.parse(from) < NOW - 32 * 86_400_000)
        return json({
          data: null,
          errors: [
            {
              message:
                'account "x" cannot request data older than 4w4d, but your query requests data from 7w ago',
            },
          ],
        });
      const rows = q.includes("containersUsageAdaptiveGroups")
        ? [
            {
              dimensions: { applicationId: toUuid(ORB_APP), label: `amp-${T1}` },
              sum: {
                allocatedMemory: 120 * GIB * 3600,
                allocatedDisk: 200e9 * 3600,
                cpuTimeSec: 7200,
                txBytes: 1e9,
              },
            },
            {
              dimensions: { applicationId: toUuid(PROV_APP), label: "" },
              sum: { allocatedMemory: 0.25 * GIB * 3600 * 100, allocatedDisk: 0, cpuTimeSec: 60, txBytes: 0 },
            },
          ]
        : q.includes("containersMetricsAdaptiveGroups")
          ? [
              {
                dimensions: { applicationId: toUuid(ORB_APP), label: `amp-${T1}` },
                sum: { containerUptime: 10 * 3600_000 },
              },
            ]
          : q.includes("durableObjectsPeriodicGroups")
            ? [{ sum: { duration: 1_000_000, rowsRead: 0, rowsWritten: 0 } }]
            : q.includes("durableObjectsInvocationsAdaptiveGroups")
              ? [{ sum: { requests: 2_000_000 } }]
              : [{ sum: { requests: 1000, cpuTimeUs: 5_000_000 } }];
      return json({ data: { viewer: { accounts: [{ r: rows }] } }, errors: null });
    }
    return json({ success: false, errors: [{ message: `unexpected ${url}` }] }, 404);
  }) as typeof globalThis.fetch;
  return { fetch, queries };
}

async function project(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cf-orbs-usage-"));
  const p = projectPaths(dir);
  await import("node:fs/promises").then((fs) => fs.mkdir(p.stateDir, { recursive: true }));
  await writeFile(p.state, JSON.stringify({ accountId: ACCOUNT, workerName: "cf-orbs" }));
  return dir;
}

const AMP_MD = [
  "- Self-hosted orbs: free.",
  `| Long thread (T-${T1}) | 1,000 | 2h | 0h | $3.00 | $0.00 | $3.00 |`,
].join("\n");

describe("cf-orbs usage", () => {
  it("reports one install, clips container data to Cloudflare's retention, and joins amp usage", async () => {
    const dir = await project();
    const cf = fakeCloudflare();
    const cap = captureUi();
    const runs: string[][] = [];
    const run = async (cmd: string, args: string[]): Promise<RunResult> => {
      runs.push([cmd, ...args]);
      if (cmd === "amp") return { code: 0, stdout: AMP_MD, stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    };
    const ctx = makeCtx(
      cap.ui,
      parseArgs(["--json", "--month", "2026-11", "--amp"], {
        json: { type: "boolean" },
        month: { type: "string" },
        amp: { type: "boolean" },
      }),
      dir,
      {
        fetch: cf.fetch,
        run,
        env: { CLOUDFLARE_API_TOKEN: "test-token-abcdefgh" },
        now: () => NOW,
      },
    );
    expect(await usageCommand(ctx)).toBe(0);
    const r = cap.results[0] as UsageReport;
    expect(r.month).toBe("2026-11");
    // Container data before now − 32 d is gone: the range starts there (+1 h), and a note says so.
    const c = r.coverage.find((x) => x.dataset === "containers")!;
    expect(c.retentionDays).toBe(32);
    expect(Date.parse(c.from)).toBe(NOW - 32 * 86_400_000 + 3600_000);
    expect(r.coverage.find((x) => x.dataset === "Worker")!.retentionDays).toBeUndefined();
    expect(r.notes[0]).toMatch(/^containers: Cloudflare keeps about 32 days/);
    // Only this install's apps and namespaces are queried.
    expect(cf.queries.every((q) => !q.includes("ffffffff"))).toBe(true);
    expect(
      cf.queries.some((q) => q.includes(`applicationId_in: ["${toUuid(ORB_APP)}", "${toUuid(PROV_APP)}"]`)),
    ).toBe(true);
    expect(cf.queries.some((q) => q.includes('scriptName: "cf-orbs"'))).toBe(true);

    expect(r.cloudflare.orbs.count).toBe(1);
    expect(r.cloudflare.perOrb[0]).toMatchObject({ orbId: `amp-${T1}`, uptimeHours: 10 });
    expect(r.cloudflare.orbs.estimateUsd.memory).toBeCloseTo(120 * 3600 * 0.0000025);
    expect(r.cloudflare.provider.use.memoryGibSeconds).toBeCloseTo(0.25 * 3600 * 100);
    expect(r.cloudflare.durableObjects.estimateUsd).toBeCloseTo(0.3 + 12.5);
    expect(r.cloudflare.snapshots).toMatchObject({ count: 1, bytes: 3e9, estimateUsd: 0 });
    expect(r.amp).toMatchObject({
      selfHostedOrbsFree: true,
      threadsMatched: 1,
      recordedUsd: 3,
      ampOrbRuntimeHours: 2,
      cloudflareOrbHours: 10,
    });
    expect(runs.find((x) => x[0] === "amp")).toEqual([
      "amp",
      "usage",
      "--details",
      "--start",
      "2026-11-01T00:00:00.000Z",
      "--end",
      "2026-12-01T00:00:00.000Z",
    ]);
  });

  it("text output labels the money as an estimate and Amp's orb compute as $0", async () => {
    const dir = await project();
    const cap = captureUi(false);
    const ctx = makeCtx(cap.ui, parseArgs([], {}), dir, {
      fetch: fakeCloudflare().fetch,
      env: { CLOUDFLARE_API_TOKEN: "test-token-abcdefgh" },
      now: () => NOW,
    });
    expect(await usageCommand(ctx)).toBe(0);
    const text = cap.lines.join("\n");
    expect(text).toMatch(/Every \$ is an estimate at Cloudflare list price \(2026-12\), not a bill\./);
    expect(text).toMatch(/Self-hosted orb compute: \$0\./);
    expect(text).toMatch(/Run with --amp/);
    expect(text).toMatch(new RegExp(`amp-${T1}`));
  });

  it("a login that cannot read analytics fails with one line", async () => {
    const dir = await project();
    const cap = captureUi();
    const ctx = makeCtx(cap.ui, parseArgs([], {}), dir, {
      fetch: fakeCloudflare({ gqlStatus: 403 }).fetch,
      env: { CLOUDFLARE_API_TOKEN: "test-token-abcdefgh" },
      now: () => NOW,
    });
    await expect(usageCommand(ctx)).rejects.toThrow(
      /^Failed: the Cloudflare login cannot read analytics \(.*\) — fix: run npx wrangler login again, or set CLOUDFLARE_API_TOKEN with Account Analytics Read$/,
    );
  });

  it("bad --month fails with one line", async () => {
    const dir = await project();
    const ctx = makeCtx(captureUi().ui, parseArgs(["--month", "Nov"], { month: { type: "string" } }), dir, {
      now: () => NOW,
    });
    await expect(usageCommand(ctx)).rejects.toThrow(
      "Failed: --month Nov is not YYYY-MM — fix: pass --month YYYY-MM, for example --month 2026-11",
    );
  });
});
