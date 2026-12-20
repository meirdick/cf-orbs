import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/args";
import { type CfSnapshot, deleteCfSnapshot, planCfDeletes } from "../src/cf-snapshots";
import { parseAge, snapshotImageRefs, snapshotsCommand, snapshotTag } from "../src/commands/snapshots";
import { renderStatus } from "../src/commands/status";
import { type Ctx, makeCtx } from "../src/context";
import { projectPaths, writeControlToken } from "../src/project";
import type { Ui } from "../src/ui";
import type { RunResult } from "../src/wrangler";

const NOW = Date.parse("2026-10-30T20:00:00Z");
const D = 86_400_000;
const TOKEN = "b".repeat(64);
const URL_ = "https://cf-orbs.x.workers.dev";
const iso = (ms: number) => new Date(ms).toISOString();

const CANDIDATES = [
  { id: "aaa111", orbId: "amp-T-1", imageKey: "orb", bytes: 1_200_000_000, lastUsedAt: iso(NOW - 12 * D) },
  { id: "bbb222", orbId: "amp-T-2", imageKey: "orb", bytes: 300_000_000, lastUsedAt: iso(NOW - 9 * D) },
];
const PRUNE = {
  candidates: CANDIDATES,
  totalBytes: 1_500_000_000,
  kept: { mapped: 1, current: 4, young: 6 },
};
const IMAGES = JSON.stringify([
  {
    name: "cf-orbs-orbsession-orb",
    tags: ["wrangler-1", snapshotTag("aaa111"), snapshotTag("bbb222")],
  },
  { name: "cf-orbs-providerhost-provider", tags: ["wrangler-2"] },
]);

function captureUi(json = false): { ui: Ui; lines: string[]; results: unknown[] } {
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

describe("cf-orbs snapshots prune", () => {
  let dir: string;
  let calls: string[];
  let forgetBodies: unknown[];
  let wrangler: string[][];
  let runResult: (args: string[]) => RunResult;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cf-orbs-prune-"));
    await writeControlToken(projectPaths(dir), TOKEN);
    await writeFile(join(dir, "cf-orbs.config.jsonc"), '{ "name": "cf-orbs" }\n');
    calls = [];
    forgetBodies = [];
    wrangler = [];
    runResult = (args) => {
      if (args.includes("list")) return { code: 0, stdout: IMAGES, stderr: "" };
      return { code: 0, stdout: "Deleted", stderr: "" };
    };
  });

  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${u.pathname}${u.search}`);
    if ((init?.headers as Record<string, string>)?.authorization !== `Bearer ${TOKEN}`)
      return new Response("", { status: 401 });
    if (u.pathname === "/v1/snapshots" && u.searchParams.get("candidates") === "1")
      return Response.json(PRUNE);
    if (u.pathname === "/v1/snapshots/forget-many" && method === "POST") {
      const b = JSON.parse(String(init?.body)) as { ids: string[] };
      forgetBodies.push(b);
      return Response.json({ forgotten: b.ids, mapped: [] });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  function ctxFor(argv: string[], json = false) {
    const cap = captureUi(json);
    const args = parseArgs(["prune", ...argv, "--url", URL_], {
      all: { type: "boolean" },
      "older-than": { type: "string" },
      yes: { type: "boolean", short: "y" },
      url: { type: "string" },
    });
    const ctx: Ctx = makeCtx(cap.ui, args, dir, {
      fetch: fakeFetch,
      env: {},
      now: () => NOW,
      run: async (_cmd, a) => {
        // No wrangler login token in these tests: prune falls back to the image-tag path.
        if (a.includes("auth")) return { code: 1, stdout: "", stderr: "Not logged in" };
        const args = a.slice(a.indexOf("containers"));
        wrangler.push(args);
        return runResult(args);
      },
    });
    return { ctx, cap };
  }

  it("without --yes lists candidates, total and kept counts, runs no wrangler, exits 0", async () => {
    const { ctx, cap } = ctxFor([]);
    expect(await snapshotsCommand(ctx)).toBe(0);
    expect(calls).toEqual(["GET /v1/snapshots?candidates=1&olderThan=604800"]);
    expect(wrangler).toEqual([]);
    const text = cap.lines.join("\n");
    expect(text).toMatch(/^CF SNAPSHOT\s+ORB\s+SIZE\s+LAST USED$/m);
    expect(text).toMatch(/^aaa111\s+amp-T-1\s+1.20 GB\s+12d ago$/m);
    expect(text).toContain("Kept: 1 in a project mapping, 4 orb disk(s), 6 used in the last 7d.");
    expect(cap.lines.at(-2)).toBe("Would delete 2 snapshot(s), 1.50 GB; rerun with --yes.");
    expect(cap.lines.at(-1)).toMatch(/newer, kept snapshot builds on/);
  });

  it("--older-than and --all set the age gate; both together is an error", async () => {
    expect(await snapshotsCommand(ctxFor(["--older-than", "36h"]).ctx)).toBe(0);
    expect(await snapshotsCommand(ctxFor(["--all"]).ctx)).toBe(0);
    expect(calls).toEqual([
      "GET /v1/snapshots?candidates=1&olderThan=129600",
      "GET /v1/snapshots?candidates=1&olderThan=0",
    ]);
    await expect(snapshotsCommand(ctxFor(["--all", "--older-than", "2d"]).ctx)).rejects.toThrow(
      /^Failed: --all and --older-than do not go together — fix: /,
    );
    await expect(snapshotsCommand(ctxFor(["--older-than", "7"]).ctx)).rejects.toThrow(
      /^Failed: bad --older-than 7 — fix: use a number and a unit/,
    );
    expect(calls).toHaveLength(2);
  });

  it("--yes with no API token deletes each image tag with wrangler, then forgets the deleted ids", async () => {
    const { ctx, cap } = ctxFor(["--yes"], true);
    expect(await snapshotsCommand(ctx)).toBe(0);
    expect(wrangler).toEqual([
      ["containers", "images", "list", "--json"],
      [
        "containers",
        "images",
        "delete",
        `cf-orbs-orbsession-orb:${snapshotTag("aaa111")}`,
        "--skip-confirmation",
      ],
      [
        "containers",
        "images",
        "delete",
        `cf-orbs-orbsession-orb:${snapshotTag("bbb222")}`,
        "--skip-confirmation",
      ],
    ]);
    expect(forgetBodies).toEqual([{ ids: ["aaa111", "bbb222"] }]);
    expect(cap.results.at(-1)).toMatchObject({
      ok: true,
      dryRun: false,
      deleted: ["aaa111", "bbb222"],
      deletedBytes: 1_500_000_000,
      failed: [],
      forgotten: ["aaa111", "bbb222"],
    });
  });

  it("one wrangler error is reported and skipped; the rest are deleted and forgotten; exit 0", async () => {
    runResult = (args) => {
      if (args.includes("list")) return { code: 0, stdout: IMAGES, stderr: "" };
      if (args.some((a) => a.endsWith(snapshotTag("aaa111"))))
        return { code: 1, stdout: "", stderr: "✘ [ERROR] Image not found\n" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const { ctx, cap } = ctxFor(["--yes"]);
    expect(await snapshotsCommand(ctx)).toBe(0);
    expect(forgetBodies).toEqual([{ ids: ["bbb222"] }]);
    expect(cap.lines).toContain(
      `Failed: wrangler could not delete cf-orbs-orbsession-orb:${snapshotTag("aaa111")} (Image not found) — fix: none needed; skipped, Cloudflare drops it at its 30-day TTL`,
    );
    expect(cap.lines.at(-1)).toBe("Deleted 1 snapshot(s), 300 MB. 1 failed and were skipped.");
  });

  it("exits 1 with a fix when wrangler cannot list images; deletes and forgets nothing", async () => {
    runResult = () => ({ code: 1, stdout: "", stderr: "✘ [ERROR] You are not logged in.\n" });
    const { ctx } = ctxFor(["--yes"]);
    await expect(snapshotsCommand(ctx)).rejects.toThrow(
      "Failed: wrangler containers images list failed: You are not logged in. — fix: run npx wrangler login, then rerun cf-orbs snapshots prune --yes",
    );
    expect(wrangler).toHaveLength(1);
    expect(forgetBodies).toEqual([]);
  });

  it("exits 1 when every delete fails", async () => {
    runResult = (args) =>
      args.includes("list")
        ? { code: 0, stdout: "[]", stderr: "" }
        : { code: 1, stdout: "", stderr: "✘ [ERROR] boom\n" };
    const { ctx } = ctxFor(["--yes"]);
    await expect(snapshotsCommand(ctx)).rejects.toThrow(
      /^Failed: no snapshot deleted; the delete failed on all 2 — fix: /,
    );
    expect(forgetBodies).toEqual([]);
    const j = ctxFor(["--yes"], true);
    expect(await snapshotsCommand(j.ctx)).toBe(1);
    expect(j.cap.results.at(-1)).toMatchObject({
      ok: false,
      deleted: [],
      failed: [
        { id: "aaa111", error: "boom" },
        { id: "bbb222", error: "boom" },
      ],
    });
  });
});

describe("prune helpers", () => {
  it("parseAge", () => {
    expect(parseAge("7d")).toBe(7 * D);
    expect(parseAge("36h")).toBe(36 * 3_600_000);
    expect(parseAge("90m")).toBe(90 * 60_000);
    for (const bad of ["", "7", "d", "1w", "-1d"]) expect(() => parseAge(bad)).toThrow(/bad --older-than/);
  });

  it("snapshotImageRefs finds the repo that holds the tag, else <worker>-orbsession-<key>", () => {
    const images = JSON.stringify([
      { name: "w-orbsession-orb", tags: [snapshotTag("a")] },
      { name: "w-orbsession-py", tags: [snapshotTag("b")] },
      { name: "other-orbsession-orb", tags: [snapshotTag("c")] },
    ]);
    const refs = snapshotImageRefs(
      "w",
      [
        { id: "a", imageKey: "py" },
        { id: "b", imageKey: "orb" },
        { id: "c", imageKey: "py" },
      ],
      images,
    );
    // Seen live 2026-10-31: the tag is the sha256 hex of the snapshot id.
    expect(snapshotTag("7ef0c3d6-0562-4021-a568-5af4b0498b04")).toBe(
      "rootfs-snapshot-3a3c736d7468ce79a4d7a6ae6e1d8161f62bb7e2c296217f115cd21b9a0f2c4f",
    );
    expect([...refs.values()]).toEqual([
      `w-orbsession-orb:${snapshotTag("a")}`,
      `w-orbsession-py:${snapshotTag("b")}`,
      `w-orbsession-py:${snapshotTag("c")}`,
    ]);
    expect(snapshotImageRefs("w", [{ id: "a", imageKey: "orb" }], "not json").get("a")).toBe(
      `w-orbsession-orb:${snapshotTag("a")}`,
    );
  });

  it("status shows prunable only when > 0", () => {
    const reg = {
      retainedSnapshots: 68,
      retainedSnapshotBytes: 3.2e9,
      projectSnapshots: 1,
      running: [],
      max: 20,
    };
    expect(
      renderStatus({ registry: { ...reg, prunableSnapshots: 40, prunableSnapshotBytes: 2.1e9 } }, NOW),
    ).toContain("prunable: 40 (2.10 GB); see cf-orbs snapshots prune");
    expect(renderStatus({ registry: { ...reg, prunableSnapshots: 0 } }, NOW)).not.toContain("prunable");
    expect(renderStatus({ registry: reg }, NOW)).not.toContain("prunable");
  });
});

describe("cf-orbs snapshots prune --yes with Cloudflare's snapshot API", () => {
  const CF = "https://api.cloudflare.com/client/v4/accounts/acct1/containers/snapshots";
  const API_TOKEN = "cf-api-token-xyz-123";
  let dir: string;
  let calls: string[];
  let forgetBodies: unknown[];
  let wrangler: string[][];
  // CF state: id -> parent. Candidates: aaa111, bbb222 (+ more per test).
  let cf: Map<string, { parent?: string; bytes: number }>;
  let deleteReply: (id: string, n: number) => Response;
  let deleteCount: Map<string, number>;
  let candidates: typeof CANDIDATES;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cf-orbs-prune-api-"));
    await writeControlToken(projectPaths(dir), TOKEN);
    await writeFile(join(dir, "cf-orbs.config.jsonc"), '{ "name": "cf-orbs" }\n');
    calls = [];
    forgetBodies = [];
    wrangler = [];
    deleteCount = new Map();
    candidates = CANDIDATES;
    cf = new Map([
      ["aaa111", { bytes: 1_100_000_000 }],
      ["bbb222", { bytes: 250_000_000 }],
    ]);
    deleteReply = (id) => {
      cf.delete(id);
      return Response.json({ success: true, result: { id, bytes_reclaimed: 1 } });
    };
  });

  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const auth = (init?.headers as Record<string, string>)?.authorization;
    if (u.origin === "https://api.cloudflare.com") {
      calls.push(`CF ${method} ${u.pathname.slice(u.pathname.lastIndexOf("/") + 1)}`);
      if (auth !== `Bearer ${API_TOKEN}`) return Response.json({ success: false }, { status: 403 });
      if (method === "GET" && u.href.startsWith(CF)) {
        const result = [...cf].map(([id, v]) => ({
          id,
          parent_snapshot_id: v.parent ?? null,
          blob_size_bytes: v.bytes,
          application_id: "app1",
        }));
        return Response.json({ success: true, result, result_info: { per_page: 1000 } });
      }
      if (method === "DELETE") {
        const id = u.pathname.slice(u.pathname.lastIndexOf("/") + 1);
        const n = (deleteCount.get(id) ?? 0) + 1;
        deleteCount.set(id, n);
        if (!cf.has(id)) return Response.json({ success: false }, { status: 404 });
        return deleteReply(id, n);
      }
      return new Response("", { status: 404 });
    }
    calls.push(`${method} ${u.pathname}${u.search}`);
    if (auth !== `Bearer ${TOKEN}`) return new Response("", { status: 401 });
    if (u.pathname === "/v1/snapshots") return Response.json({ ...PRUNE, candidates });
    if (u.pathname === "/v1/snapshots/forget-many" && method === "POST") {
      const b = JSON.parse(String(init?.body)) as { ids: string[] };
      forgetBodies.push(b);
      return Response.json({ forgotten: b.ids, mapped: [] });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  function ctxFor(env: NodeJS.ProcessEnv, authStdout = "") {
    const cap = captureUi(true);
    const args = parseArgs(["prune", "--yes", "--url", URL_], {
      all: { type: "boolean" },
      "older-than": { type: "string" },
      yes: { type: "boolean", short: "y" },
      url: { type: "string" },
    });
    let t = NOW;
    const ctx: Ctx = makeCtx(cap.ui, args, dir, {
      fetch: fakeFetch,
      env,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
      run: async (_cmd, a) => {
        wrangler.push(a.slice(a.findIndex((x) => x === "auth" || x === "whoami" || x === "containers")));
        if (a.includes("auth")) return { code: 0, stdout: authStdout, stderr: "" };
        if (a.includes("whoami"))
          return {
            code: 0,
            stdout: JSON.stringify({ loggedIn: true, accounts: [{ id: "acct1", name: "A" }] }),
            stderr: "",
          };
        return { code: 1, stdout: "", stderr: "should not run" };
      },
    });
    return { ctx, cap };
  }

  it("uses CLOUDFLARE_API_TOKEN, deletes through the API, forgets, never runs wrangler images", async () => {
    const { ctx, cap } = ctxFor({ CLOUDFLARE_API_TOKEN: API_TOKEN, CLOUDFLARE_ACCOUNT_ID: "acct1" });
    expect(await snapshotsCommand(ctx)).toBe(0);
    expect(wrangler).toEqual([]);
    expect(calls.filter((c) => c.startsWith("CF"))).toEqual([
      "CF GET snapshots",
      "CF DELETE aaa111",
      "CF DELETE bbb222",
    ]);
    expect(forgetBodies).toEqual([{ ids: ["aaa111", "bbb222"] }]);
    expect(cap.results.at(-1)).toMatchObject({ ok: true, deleted: ["aaa111", "bbb222"], failed: [] });
    expect(JSON.stringify([cap.lines, cap.results])).not.toContain(API_TOKEN);
  });

  it("takes the token from the wrangler login and the account from whoami", async () => {
    const { ctx } = ctxFor({}, JSON.stringify({ type: "oauth", token: API_TOKEN }));
    expect(await snapshotsCommand(ctx)).toBe(0);
    expect(wrangler).toEqual([
      ["auth", "token", "--json"],
      ["whoami", "--json"],
    ]);
    expect(forgetBodies).toEqual([{ ids: ["aaa111", "bbb222"] }]);
  });

  it("deletes children before parents and keeps a parent that a kept snapshot builds on", async () => {
    // keep1 (not a candidate) <- aaa111; ccc333 <- bbb222 (both candidates); ddd444 <- keep2? no: ddd444 is a root
    cf.set("aaa111", { parent: undefined, bytes: 1 });
    cf.set("keep1", { parent: "aaa111", bytes: 1 });
    cf.set("ccc333", { parent: "bbb222", bytes: 1 });
    candidates = [
      ...CANDIDATES,
      { id: "ccc333", orbId: "amp-T-2", imageKey: "orb", bytes: 1, lastUsedAt: iso(NOW - 20 * D) },
    ];
    const { ctx, cap } = ctxFor({ CLOUDFLARE_API_TOKEN: API_TOKEN, CLOUDFLARE_ACCOUNT_ID: "acct1" });
    expect(await snapshotsCommand(ctx)).toBe(0);
    expect(calls.filter((c) => c.startsWith("CF DELETE"))).toEqual(["CF DELETE ccc333", "CF DELETE bbb222"]);
    expect(cap.results.at(-1)).toMatchObject({
      deleted: ["ccc333", "bbb222"],
      skipped: [{ id: "aaa111", reason: "a kept snapshot builds on it" }],
    });
    expect(forgetBodies).toEqual([{ ids: ["ccc333", "bbb222"] }]);
  });

  it("202 repeats the delete until 404; 409 in use and 409 has children are kept; 404 is gone", async () => {
    cf.set("ccc333", { bytes: 1 });
    cf.set("ddd444", { bytes: 1 });
    candidates = [
      ...CANDIDATES,
      { id: "ccc333", orbId: "amp-T-3", imageKey: "orb", bytes: 1, lastUsedAt: iso(NOW - 20 * D) },
      { id: "ddd444", orbId: "amp-T-4", imageKey: "orb", bytes: 1, lastUsedAt: iso(NOW - 20 * D) },
      { id: "eee555", orbId: "amp-T-5", imageKey: "orb", bytes: 1, lastUsedAt: iso(NOW - 20 * D) },
    ];
    deleteReply = (id, n) => {
      if (id === "aaa111") {
        if (n < 3) return Response.json({ success: true, result: { id } }, { status: 202 });
        cf.delete(id);
        return Response.json({ success: false }, { status: 404 });
      }
      if (id === "bbb222")
        return Response.json(
          {
            success: false,
            errors: [
              {
                code: 1000,
                message: JSON.stringify({
                  error: "SNAPSHOT_IN_USE",
                  details: { expires_at: "2026-10-30T21:00:00Z" },
                }),
              },
            ],
          },
          { status: 409 },
        );
      if (id === "ccc333")
        return Response.json(
          {
            success: false,
            // The shape Cloudflare returned live on 2026-12-19.
            errors: [
              {
                code: 1000,
                message: JSON.stringify({ error: "SNAPSHOT_HAS_CHILDREN", details: { child_ids: ["zzz"] } }),
              },
            ],
          },
          { status: 409 },
        );
      return Response.json({ success: false, errors: [{ message: "boom" }] }, { status: 500 });
    };
    const { ctx, cap } = ctxFor({ CLOUDFLARE_API_TOKEN: API_TOKEN, CLOUDFLARE_ACCOUNT_ID: "acct1" });
    expect(await snapshotsCommand(ctx)).toBe(0);
    expect(deleteCount.get("aaa111")).toBe(3);
    expect(deleteCount.get("ccc333")).toBe(2); // one retry pass
    expect(deleteCount.has("eee555")).toBe(false); // not listed: gone
    expect(cap.results.at(-1)).toMatchObject({
      deleted: ["aaa111"],
      gone: ["eee555"],
      skipped: [
        { id: "bbb222", reason: "in use until 2026-10-30T21:00:00Z" },
        { id: "ccc333", reason: "has children zzz" },
      ],
      failed: [{ id: "ddd444", error: "boom" }],
    });
    expect(forgetBodies).toEqual([{ ids: ["aaa111", "eee555"] }]);
  });

  it("falls back to the image-tag path when the list API refuses the token", async () => {
    const { ctx, cap } = ctxFor({ CLOUDFLARE_API_TOKEN: "wrong-token-123", CLOUDFLARE_ACCOUNT_ID: "acct1" });
    await expect(snapshotsCommand(ctx)).rejects.toThrow(/images list failed/);
    expect(cap.lines.some((l) => /list API failed \(HTTP 403\); deleting through wrangler/.test(l))).toBe(
      true,
    );
    expect(wrangler).toEqual([["containers", "images", "list", "--json"]]);
  });
});

describe("planCfDeletes", () => {
  const snaps = (pairs: [string, string | undefined][]) =>
    new Map<string, CfSnapshot>(pairs.map(([id, parentId]) => [id, { id, parentId, bytes: 0 }]));
  it("orders deepest first, splits gone and blocked", () => {
    const all = snaps([
      ["a", undefined],
      ["b", "a"],
      ["c", "b"],
      ["x", undefined],
      ["y", "x"],
    ]);
    expect(planCfDeletes(["a", "b", "c", "x", "q"], all)).toEqual({
      order: ["c", "b", "a"],
      gone: ["q"],
      blocked: ["x"],
    });
  });
});

describe("deleteCfSnapshot", () => {
  const auth = { token: "t-123456789", accountId: "a" };
  const reply = (status: number, body: unknown) =>
    (async () => Response.json(body, { status })) as typeof fetch;
  it("reads the 409 fields as the docs show them too", async () => {
    expect(
      await deleteCfSnapshot(
        reply(409, { errors: [{ code: "SNAPSHOT_IN_USE", message: "x", expires_at: "T" }] }),
        auth,
        "s",
      ),
    ).toEqual({ kind: "in-use", expiresAt: "T" });
    expect(
      await deleteCfSnapshot(
        reply(409, { errors: [{ code: "SNAPSHOT_HAS_CHILDREN", message: "x", child_ids: ["c"] }] }),
        auth,
        "s",
      ),
    ).toEqual({ kind: "has-children", childIds: ["c"] });
    expect(await deleteCfSnapshot(reply(200, { result: { bytes_reclaimed: 5 } }), auth, "s")).toEqual({
      kind: "deleted",
      bytes: 5,
    });
    expect(await deleteCfSnapshot(reply(202, {}), auth, "s")).toEqual({ kind: "pending" });
    expect(await deleteCfSnapshot(reply(404, {}), auth, "s")).toEqual({ kind: "gone" });
  });
});
