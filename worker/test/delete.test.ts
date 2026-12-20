import { describe, expect, it } from "vitest";
import type { OpRequest, OrbRecord } from "../src/core/types";
import { runDelete } from "../src/orb/delete";
import { runPause } from "../src/orb/pause";
import { runSpawn } from "../src/orb/spawn";
import { makeOrbCtx, type OrbHarness } from "./fake-registry";

const spawnReq: OpRequest = { op: "spawn", token: "tok-123456" };
const orb = async (h: OrbHarness) => (await h.kv.get<OrbRecord>("orb"))!;

describe("runDelete (D13)", () => {
  it("destroys, drops the handle, keeps project maps, writes a tombstone, releases the slot", async () => {
    const h = makeOrbCtx();
    await runSpawn(h.newOp(), spawnReq);
    await runPause(h.newOp(), { op: "pause", snapshotId: "snap-p" });
    await runSpawn(h.newOp(), spawnReq);
    expect(h.fake.running).toBe(true);
    expect(await runDelete(h.newOp())).toEqual({ ok: true });
    const rec = await orb(h);
    expect(h.fake.running).toBe(false);
    expect(rec.state).toBe("deleted");
    expect(rec.handle).toBeUndefined();
    expect(rec.deletedAt).toBe(new Date(h.clock.now()).toISOString());
    expect(h.registry.projects.has("snap-p")).toBe(true);
    expect(h.registry.slots.size).toBe(0);
  });

  it("delete twice is ok and keeps the first tombstone", async () => {
    const h = makeOrbCtx();
    await runSpawn(h.newOp(), spawnReq);
    await runDelete(h.newOp());
    const at = (await orb(h)).deletedAt;
    h.clock.advance(60_000);
    expect(await runDelete(h.newOp())).toEqual({ ok: true });
    expect((await orb(h)).deletedAt).toBe(at);
    expect(h.fake.destroyCount).toBe(1);
  });

  it("spawn after delete with a new token starts a new orb (idle orb cleanup, orb swap)", async () => {
    const h = makeOrbCtx();
    await runSpawn(h.newOp(), spawnReq);
    await runPause(h.newOp(), { op: "pause" });
    await runDelete(h.newOp());
    h.clock.advance(60_000);
    const r = await runSpawn(h.newOp(), { op: "spawn", token: "tok-new-999" });
    expect(r).toMatchObject({ ok: true, source: "image" });
    const rec = await orb(h);
    expect(rec.deletedAt).toBeUndefined();
    expect(rec.state).toBe("awake");
    expect(h.lines.some((l) => /deleted at .*starting a new orb/.test(l))).toBe(true);
  });

  it("spawn after delete with a new token uses ORB_SNAPSHOT_ID like a new orb", async () => {
    const h = makeOrbCtx();
    await runSpawn(h.newOp(), spawnReq);
    await runPause(h.newOp(), { op: "pause", snapshotId: "snap-p" });
    await runDelete(h.newOp());
    const r = await runSpawn(h.newOp(), { op: "spawn", token: "tok-new-999", snapshotId: "snap-p" });
    expect(r).toMatchObject({ ok: true, source: "project-snapshot" });
  });

  it("a spawn job from before the delete (same token) is refused and starts nothing", async () => {
    const h = makeOrbCtx();
    await runSpawn(h.newOp(), spawnReq);
    await runDelete(h.newOp());
    const starts = h.fake.startCount;
    const r = await runSpawn(h.newOp(), spawnReq);
    expect(!r.ok && r.error).toMatch(/^Failed: spawn job from before the delete at \d{4}-.* — fix: /);
    expect(h.fake.startCount).toBe(starts);
    expect((await orb(h)).deletedAt).toBeDefined();
  });

  it("a later delete still refuses old tokens from before the first delete", async () => {
    const h = makeOrbCtx();
    await runSpawn(h.newOp(), spawnReq);
    await runDelete(h.newOp());
    await runSpawn(h.newOp(), { op: "spawn", token: "tok-new-999" });
    await runDelete(h.newOp());
    for (const token of ["tok-123456", "tok-new-999"]) {
      const r = await runSpawn(h.newOp(), { op: "spawn", token });
      expect(r.ok).toBe(false);
    }
    expect(await runSpawn(h.newOp(), { op: "spawn", token: "tok-third-1" })).toMatchObject({ ok: true });
  });

  it("a tombstone from older code (no token hashes) lets any spawn start a new orb", async () => {
    const h = makeOrbCtx();
    await runSpawn(h.newOp(), spawnReq);
    await runDelete(h.newOp());
    const rec = await orb(h);
    delete rec.spawnTokenShas;
    await h.kv.put("orb", rec);
    expect(await runSpawn(h.newOp(), spawnReq)).toMatchObject({ ok: true, source: "image" });
  });

  it("pause after delete is a no-op success", async () => {
    const h = makeOrbCtx();
    await runSpawn(h.newOp(), spawnReq);
    await runDelete(h.newOp());
    expect(await runPause(h.newOp(), { op: "pause", snapshotId: "snap-p" })).toEqual({ ok: true });
    expect(h.fake.snapshotCount).toBe(0);
    expect((await orb(h)).state).toBe("deleted");
  });

  it("delete of a partial orb (never spawned) is ok", async () => {
    const h = makeOrbCtx();
    expect(await runDelete(h.ctx)).toEqual({ ok: true });
    expect((await orb(h)).state).toBe("deleted");
  });
});
