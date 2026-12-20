import { describe, expect, it } from "vitest";
import { parseOpRequest } from "../src/api";
import { parseConfig } from "../src/core/config";
import { DEFAULT_CONFIG, type OpRequest, type OrbRecord } from "../src/core/types";
import { runDelete } from "../src/orb/delete";
import { runPause } from "../src/orb/pause";
import { runSpawn } from "../src/orb/spawn";
import { makeOrbCtx } from "./fake-registry";

const BIG = { vcpu: 4, memoryMib: 12288, diskMb: 20000 };
const SMALL = { vcpu: 1, memoryMib: 3072, diskMb: 8000 };
const spawn = (o: Partial<OpRequest> = {}): OpRequest => ({ op: "spawn", token: "tok-123456", ...o });

describe("orb types (ORB_TYPE → instance)", () => {
  it("parseConfig: default {}; validates names and sizes; fastTmpfsGb checks the smallest type", () => {
    expect(parseConfig(undefined).orbTypes).toEqual({});
    expect(DEFAULT_CONFIG.orbTypes).toEqual({});
    const c = parseConfig(JSON.stringify({ orbTypes: { small: SMALL, "gpu.l": "standard-4" } }));
    expect(c.orbTypes).toEqual({ small: SMALL, "gpu.l": "standard-4" });
    expect(() => parseConfig(JSON.stringify({ orbTypes: { "bad name": SMALL } }))).toThrow(
      /^Failed: orbTypes key "bad name" must be/,
    );
    expect(() => parseConfig(JSON.stringify({ orbTypes: { tiny: "lite" } }))).toThrow(
      /^Failed: orbTypes\.tiny: instance lite is too small/,
    );
    expect(() => parseConfig(JSON.stringify({ orbTypes: [] }))).toThrow(/^Failed: orbTypes must be/);
    expect(() => parseConfig(JSON.stringify({ fastTmpfsGb: 2, orbTypes: { small: SMALL } }))).toThrow(
      /fastTmpfsGb 2 leaves less than 3 GiB of the orb's 3 GiB memory/,
    );
  });

  it("parseOpRequest keeps orbType", () => {
    expect(parseOpRequest({ op: "spawn", token: "t", orbType: "small" })).toEqual({
      op: "spawn",
      token: "t",
      orbType: "small",
    });
    expect(parseOpRequest({ op: "spawn", token: "t", orbType: "x".repeat(65) })).toMatch(/orbType is longer/);
  });

  it("a new orb of a listed type gets that size and keeps it on restore", async () => {
    const h = makeOrbCtx({ config: { instance: BIG, orbTypes: { small: SMALL } } });
    expect(await runSpawn(h.newOp(), spawn({ orbType: "small" }))).toMatchObject({
      ok: true,
      source: "image",
    });
    expect(h.fake.startedWith?.instance).toEqual(SMALL);
    const rec = (await h.kv.get<OrbRecord>("orb"))!;
    expect(rec.instance).toEqual(SMALL);
    expect(rec.orbType).toBe("small");
    expect(h.lines.some((l) => /^orb type small: 1 vCPU, 3 GiB, 8 GB disk$/.test(l))).toBe(true);
    await runPause(h.newOp(), { op: "pause" });
    // Restore: the per-orb disk keeps its size, even with no ORB_TYPE (older dispatch.sh).
    expect(await runSpawn(h.newOp(), spawn({ token: "tok-2-abcdef" }))).toMatchObject({
      source: "per-orb-snapshot",
    });
    expect(h.fake.startedWith?.instance).toEqual(SMALL);
  });

  it("no ORB_TYPE (older dispatch.sh, or no orb types in Amp) keeps the default size", async () => {
    const h = makeOrbCtx({ config: { instance: BIG, orbTypes: { small: SMALL } } });
    await runSpawn(h.newOp(), spawn());
    expect(h.fake.startedWith?.instance).toEqual(BIG);
  });

  it("an unknown type gets the default size and a setup-log line", async () => {
    const h = makeOrbCtx({ config: { instance: BIG, orbTypes: { small: SMALL } } });
    await runSpawn(h.newOp(), spawn({ orbType: "huge" }));
    expect(h.fake.startedWith?.instance).toEqual(BIG);
    expect(h.lines.some((l) => /orb type huge is not in orbTypes/.test(l))).toBe(true);
  });

  it("no orbTypes in the config: ORB_TYPE changes nothing and logs nothing", async () => {
    const h = makeOrbCtx({ config: { instance: BIG } });
    await runSpawn(h.newOp(), spawn({ orbType: "small" }));
    expect(h.fake.startedWith?.instance).toEqual(BIG);
    expect(h.lines.some((l) => /orb type/.test(l))).toBe(false);
  });

  it("orb swap: delete, then a spawn with a new type and token starts a new orb of that size", async () => {
    const h = makeOrbCtx({ config: { instance: BIG, orbTypes: { small: SMALL, big: BIG } } });
    await runSpawn(h.newOp(), spawn({ orbType: "small" }));
    await runDelete(h.newOp());
    expect(await runSpawn(h.newOp(), spawn({ orbType: "big", token: "tok-swap-999" }))).toMatchObject({
      ok: true,
      source: "image",
    });
    expect(h.fake.startedWith?.instance).toEqual(BIG);
    expect((await h.kv.get<OrbRecord>("orb"))?.orbType).toBe("big");
  });
});
