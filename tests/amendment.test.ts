import assert from "node:assert/strict";
import { test } from "node:test";
import { report, save, saved, verify } from "../src/report/audit.js";
import { recheck } from "../src/report/recheck.js";
import { evidence as checks, fixture } from "./fixtures.js";
import type { Amendment } from "../src/survey/observations.js";

function amendment(partial: Partial<Amendment> & Pick<Amendment, "id" | "target">): Amendment {
  return {
    observer: "Quartz", leg: "First", item: "Metric", from: 0, to: 100,
    observed: 15, delivered: 21, chunk: 1, state: "confirmed", ...partial,
  };
}

test("a sub-range amendment corrects only the exact span and leaves the original confirmation in force", async t => {
  const f = await fixture();
  t.after(f.close);
  // PipeB/Drain relies on a single witness (Stone). The correction retracts
  // Stone's confirmation on [20,50) only; every other metre keeps its vote.
  await f.json("observations.json", {
    observations: checks(),
    amendments: [amendment({ id: "FixOne", target: "SOne", observer: "Stone",
      leg: "Second", item: "Metric", from: 20, to: 50, state: "obscured" })],
  });
  const state = await report(f.input, 21);
  assert.deepEqual(state.zones[1].pieces.map(row => [row.from, row.to, row.state]), [
    [10, 20, "covered"], [20, 50, "contradictory_evidence"], [50, 70, "covered"],
  ]);
  const applied = state.witnesses.amendments.applied;
  assert.deepEqual(applied.map(row => [row.id, row.target, row.from, row.to, row.state]), [
    ["FixOne", "SOne", 20, 50, "obscured"],
  ]);
  assert.deepEqual(state.witnesses.amendments.pending, []);
  // The untouched fragments still carry the original single-witness vote.
  const pieces = state.zones[1].pieces;
  assert.deepEqual(pieces[0].measurement!.witnesses, ["Stone"]);
  assert.equal(pieces[1].measurement, undefined);
  assert.deepEqual(pieces[2].measurement!.witnesses, ["Stone"]);
  // PipeA was never mentioned by the correction and remains fully covered.
  assert.equal(state.zones[0].state, "complete");
});

test("a confirmed correction with new endpoints splits the receipt into provenance fragments", async t => {
  const f = await fixture();
  t.after(f.close);
  await f.json("observations.json", {
    observations: checks(),
    amendments: [amendment({ id: "Rewrite", target: "SOne", observer: "Stone",
      leg: "Second", item: "Metric", from: 30, to: 60, state: "confirmed" })],
  });
  const state = await report(f.input, 21);
  // The effective acknowledgments split Stone's receipt into the kept tail,
  // the corrected middle (tagged with its amendment id and chunk) and kept head.
  const metricVotes = state.witnesses.acknowledgments
    .filter(row => row.observer === "Stone" && row.item === "Metric")
    .map(row => [row.from, row.to, row.amendment ?? null]);
  assert.deepEqual(metricVotes, [
    [10, 30, null], [30, 60, "Rewrite"], [60, 70, null],
  ]);
  assert.deepEqual(state.witnesses.amendments.applied.map(row => [row.id, row.chunk]), [["Rewrite", 1]]);
  assert.equal(state.witnesses.amendments.pending.length, 0);
});

test("an obscured amendment retracts the vote on its span and marks that span contradictory", async t => {
  const f = await fixture();
  t.after(f.close);
  await f.json("observations.json", {
    observations: checks(),
    amendments: [amendment({ id: "Retract", target: "QOne", from: 20, to: 50, state: "obscured" })],
  });
  const state = await report(f.input, 21);
  assert.deepEqual(state.zones[0].pieces.map(row => [row.from, row.to, row.state]), [
    [0, 20, "covered"], [20, 50, "contradictory_evidence"], [50, 100, "covered"],
  ]);
  assert.equal(state.zones[1].state, "complete");
});

test("amendments are delivered in disjoint chunks and another receipt's confirmation stays valid", async t => {
  const f = await fixture();
  t.after(f.close);
  const stone = { observer: "Stone", leg: "Second", item: "Metric" } as const;
  await f.json("observations.json", {
    observations: checks(),
    amendments: [
      amendment({ id: "FixA", target: "SOne", ...stone, from: 20, to: 35, chunk: 1, state: "obscured" }),
      amendment({ id: "FixB", target: "SOne", ...stone, from: 50, to: 65, chunk: 2, state: "obscured" }),
    ],
  });
  const state = await report(f.input, 21);
  assert.deepEqual(state.zones[1].pieces.map(row => [row.from, row.to, row.state]), [
    [10, 20, "covered"], [20, 35, "contradictory_evidence"],
    [35, 50, "covered"], [50, 65, "contradictory_evidence"], [65, 70, "covered"],
  ]);
  assert.deepEqual(state.witnesses.amendments.applied.map(row => row.id), ["FixA", "FixB"]);
  // PipeA was never mentioned by the correction and remains fully covered.
  assert.equal(state.zones[0].state, "complete");
  assert.equal(state.zones[0].covered, 100);
});

test("overlapping chunks cannot both amend the same span; the losing chunk stays pending", async t => {
  const f = await fixture();
  t.after(f.close);
  const stone = { observer: "Stone", leg: "Second", item: "Metric" } as const;
  await f.json("observations.json", {
    observations: checks(),
    amendments: [
      amendment({ id: "FixA", target: "SOne", ...stone, from: 20, to: 50, chunk: 1, state: "obscured" }),
      amendment({ id: "FixB", target: "SOne", ...stone, from: 40, to: 60, chunk: 2, state: "obscured" }),
    ],
  });
  const state = await report(f.input, 21);
  assert.deepEqual(state.witnesses.amendments.applied.map(row => [row.id, row.from, row.to]), [
    ["FixA", 20, 50],
  ]);
  assert.deepEqual(state.witnesses.amendments.pending.map(row => [row.id, row.reason]), [
    ["FixB", "overlap"],
  ]);
  assert.deepEqual(state.zones[1].pieces.map(row => [row.from, row.to, row.state]), [
    [10, 20, "covered"], [20, 50, "contradictory_evidence"], [50, 70, "covered"],
  ]);
});

test("a supplement without a clear pointer to an acknowledged receipt remains pending and changes no coverage", async t => {
  const f = await fixture();
  t.after(f.close);
  await f.json("observations.json", {
    observations: checks(),
    amendments: [
      amendment({ id: "Dangling", target: "Missing", from: 0, to: 30 }),
      amendment({ id: "OutOfSample", target: "QOne", from: 0, to: 101 }),
      amendment({ id: "WrongObserver", target: "GOne", observer: "Quartz" }),
    ],
  });
  const state = await report(f.input, 21);
  assert.deepEqual(state.witnesses.amendments.pending.map(row => [row.id, row.reason]), [
    ["Dangling", "unknown_target"], ["OutOfSample", "outside_sample"], ["WrongObserver", "unknown_target"],
  ]);
  assert.deepEqual(state.witnesses.amendments.applied, []);
  assert.equal(state.zones[0].state, "complete");
});

test("the review reports the exact re-survey intervals, retained coverage and pending supplements", async t => {
  const f = await fixture();
  t.after(f.close);
  const archive = f.path("signed.json");
  await f.json("observations.json", {
    observations: checks(),
    amendments: [
      amendment({ id: "FixOne", target: "SOne", observer: "Stone",
        leg: "Second", item: "Metric", from: 30, to: 50, state: "obscured" }),
      amendment({ id: "Dangling", target: "Missing", observer: "Stone",
        leg: "Second", item: "Metric", from: 10, to: 20 }),
    ],
  });
  await save(f.input, 21, archive);
  const review = await recheck(archive);
  assert.equal(review.audit, (await recheck(archive)).audit);
  const drain = review.rows.find(row => row.zone === "Drain")!;
  assert.deepEqual(drain.recheck, [{ from: 30, to: 50 }]);
  assert.deepEqual(drain.retained, [{ from: 10, to: 30 }, { from: 50, to: 70 }]);
  const arch = review.rows.find(row => row.zone === "Arch")!;
  assert.deepEqual(arch.retained, [{ from: 0, to: 100 }]);
  assert.deepEqual(arch.recheck, []);
  assert.deepEqual(review.pending.map(row => [row.id, row.reason]), [["Dangling", "unknown_target"]]);
});

test("a correction arriving after the cutoff cannot appear inside an already signed report", async t => {
  const f = await fixture();
  t.after(f.close);
  const archive = f.path("initial.json");
  // The old report is signed while only the original receipts are on disk.
  await save(f.input, 18, archive);
  // A later correction is then appended to the observation packet.
  await f.json("observations.json", {
    observations: checks(),
    amendments: [amendment({ id: "Late", target: "SOne", observer: "Stone",
      leg: "Second", item: "Metric", from: 20, to: 50, delivered: 21, state: "obscured" })],
  });
  const { report: signed } = await saved(archive);
  assert.equal(signed.witnesses.amendments.applied.length, 0);
  assert.equal(signed.zones[1].state, "complete");
  // Replaying the old report against the newer on-disk inputs must fail rather
  // than let the latest supplement masquerade as part of the old signature.
  await assert.rejects(() => verify(f.input, archive), /differs/);
  // The same packet, read under a cutoff that includes minute 21, applies it.
  const later = await report(f.input, 21);
  assert.deepEqual(later.witnesses.amendments.applied.map(row => row.id), ["Late"]);
  assert.equal(later.zones[1].pieces[1].state, "contradictory_evidence");
});

test("a cutoff before delivery keeps a correction out even when the packet already contains it", async t => {
  const f = await fixture();
  t.after(f.close);
  await f.json("observations.json", {
    observations: checks(),
    amendments: [amendment({ id: "OnTime", target: "SOne", observer: "Stone",
      leg: "Second", item: "Metric", from: 20, to: 50, delivered: 21, state: "obscured" })],
  });
  const before = await report(f.input, 20);
  assert.equal(before.witnesses.amendments.applied.length, 0);
  assert.equal(before.zones[1].state, "complete");
  const after = await report(f.input, 21);
  assert.deepEqual(after.witnesses.amendments.applied.map(row => row.id), ["OnTime"]);
  assert.equal(after.zones[1].pieces[1].state, "contradictory_evidence");
});

test("a signed report replays byte-for-byte once the correction set is part of its own cutoff", async t => {
  const f = await fixture();
  t.after(f.close);
  const archive = f.path("signed.json");
  await f.json("observations.json", {
    observations: checks(),
    amendments: [amendment({ id: "FixOne", target: "QOne", from: 20, to: 50 })],
  });
  await save(f.input, 21, archive);
  const checked = await verify(f.input, archive);
  assert.equal(checked.verified, true);
  const review = await recheck(archive);
  assert.equal(review.cutoff, 21);
});
