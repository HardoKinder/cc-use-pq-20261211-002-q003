import { collect, encode, integer, label, mapFields, sorted } from "../contracts/scalar.js";
import type { Scope } from "../contracts/scope.js";
import type { Leg } from "./legs.js";

export interface Observation {
  id: string;
  observer: string;
  leg: string;
  item: string;
  from: number;
  to: number;
  observed: number;
  delivered: number;
  state: "confirmed" | "obscured";
  amendment?: string;
  chunk?: number;
}

export interface Amendment {
  id: string;
  target: string;
  observer: string;
  leg: string;
  item: string;
  from: number;
  to: number;
  observed: number;
  delivered: number;
  chunk: number;
  state: "confirmed" | "obscured";
}

export type PendingReason = "unknown_target" | "observer_scope" | "outside_sample" | "overlap" | "conflict";

export interface Pending {
  id: string;
  target: string;
  observer: string;
  leg: string;
  item: string;
  from: number;
  to: number;
  chunk: number;
  state: "confirmed" | "obscured";
  delivered: number;
  reason: PendingReason;
}

export interface AppliedAmendment {
  id: string;
  target: string;
  observer: string;
  leg: string;
  item: string;
  from: number;
  to: number;
  chunk: number;
  state: "confirmed" | "obscured";
  observed: number;
  delivered: number;
}

export interface Amendments {
  applied: AppliedAmendment[];
  pending: Pending[];
  duplicates: number;
}

export interface Evidence {
  acknowledgments: Observation[];
  duplicates: number;
  conflicts: string[];
  ignored: Array<{ id: string; reason: "unknown_sample" | "observer_scope" | "outside_sample" }>;
  amendments: Amendments;
}

function row(raw: unknown): Observation {
  const data = mapFields(raw, ["id", "observer", "leg", "item", "from", "to", "observed", "delivered", "state"], "observer receipt");
  if (data.state !== "confirmed" && data.state !== "obscured") {
    throw new Error("unknown observer disposition");
  }
  const from = integer(data.from, "observation start");
  const observed = integer(data.observed, "observed minute");
  return { id: label(data.id, "receipt"), observer: label(data.observer, "observer"),
    leg: label(data.leg, "observed leg"), item: label(data.item, "observed item"), from,
    to: integer(data.to, "observation end", from + 1), observed,
    delivered: integer(data.delivered, "receipt minute", observed), state: data.state };
}

function correction(raw: unknown): Amendment {
  const data = mapFields(raw, ["id", "target", "observer", "leg", "item", "from", "to", "observed",
    "delivered", "chunk", "state"], "receipt amendment");
  if (data.state !== "confirmed" && data.state !== "obscured") {
    throw new Error("unknown observer disposition");
  }
  const from = integer(data.from, "amendment start");
  const observed = integer(data.observed, "observed minute");
  return { id: label(data.id, "amendment"), target: label(data.target, "amended receipt"),
    observer: label(data.observer, "observer"), leg: label(data.leg, "observed leg"),
    item: label(data.item, "observed item"), from,
    to: integer(data.to, "amendment end", from + 1), observed,
    delivered: integer(data.delivered, "receipt minute", observed),
    chunk: integer(data.chunk, "amendment chunk", 1), state: data.state };
}

export interface Submission {
  observations: Observation[];
  amendments: Amendment[];
}

export function submissions(raw: unknown): Submission {
  const data = mapFields(raw, ["observations", "amendments"], "observer submission");
  return {
    observations: collect(data.observations ?? [], 40_000, row),
    amendments: collect(data.amendments ?? [], 40_000, correction),
  };
}

export function observations(raw: unknown): Observation[] {
  return submissions(raw).observations;
}

function sampleKey(value: Pick<Observation, "leg" | "item">) {
  return value.leg + "/" + value.item;
}

function receiptKey(value: Pick<Observation, "observer" | "id">) {
  return value.observer + "/" + value.id;
}

function fragment(receipt: Observation, from: number, to: number, amendment: AppliedAmendment): Observation {
  return { ...receipt, from, to, observed: amendment.observed, state: amendment.state,
    amendment: amendment.id, chunk: amendment.chunk };
}

/**
 * Cut an acknowledgment around the sub-ranges replaced by its amendments.
 * The parts outside every amended chunk keep the original confirmation;
 * each amended chunk becomes its own fragment carrying the new disposition.
 */
function splitReceipt(receipt: Observation, applied: AppliedAmendment[]): Observation[] {
  const chunks = applied.filter(item => item.target === receipt.id && item.observer === receipt.observer)
    .sort((a, b) => a.from - b.from || a.to - b.to || sorted(a.id, b.id));
  if (chunks.length === 0) {
    return [receipt];
  }
  const pieces: Observation[] = [];
  let cursor = receipt.from;
  for (const amendment of chunks) {
    const from = Math.max(amendment.from, receipt.from);
    const to = Math.min(amendment.to, receipt.to);
    if (from > cursor) {
      pieces.push({ ...receipt, from: cursor, to: from });
    }
    pieces.push(fragment(receipt, from, to, amendment));
    cursor = Math.max(cursor, to);
  }
  if (cursor < receipt.to) {
    pieces.push({ ...receipt, from: cursor, to: receipt.to });
  }
  return pieces;
}

export function checkObservations(rows: Observation[], sessions: Leg[], scope: Scope, cutoff: number,
  correctionRows: Amendment[] = []): Evidence {
  const targets = new Map(sessions.flatMap(leg => leg.samples.map(sample => [sampleKey(sample), { leg, sample }] as const)));
  const grouped = new Map<string, Observation[]>();
  for (const receipt of rows.filter(item => item.delivered <= cutoff)) {
    const key = receiptKey(receipt);
    const group = grouped.get(key) ?? [];
    group.push(receipt);
    grouped.set(key, group);
  }
  const acknowledgments: Observation[] = [];
  const conflicts = new Set<string>();
  const ignored: Evidence["ignored"] = [];
  let duplicates = 0;
  const accepted = new Map<string, Observation>();
  for (const key of [...grouped.keys()].sort(sorted)) {
    const copies = grouped.get(key)!.sort((a, b) => a.delivered - b.delivered);
    const [receipt, ...rest] = copies;
    const semantic = ({ delivered: _minute, ...body }: Observation) => encode(body);
    if (rest.some(item => semantic(item) !== semantic(receipt))) {
      for (const item of copies) {
        conflicts.add(sampleKey(item));
      }
      continue;
    }
    duplicates += rest.length;
    const target = targets.get(sampleKey(receipt));
    if (!target) {
      ignored.push({ id: key, reason: "unknown_sample" });
    } else if (!scope.observers.get(receipt.observer)?.pipes.includes(target.leg.pipe)) {
      ignored.push({ id: key, reason: "observer_scope" });
    } else if (receipt.from < target.sample.from || receipt.to > target.sample.to || receipt.observed < target.sample.time) {
      ignored.push({ id: key, reason: "outside_sample" });
    } else {
      acknowledgments.push(receipt);
      accepted.set(key, receipt);
    }
  }

  const amendments = checkAmendments(correctionRows, cutoff, accepted, targets, scope);

  // Re-emit every acknowledgment as fragments so amended sub-ranges replace
  // only the exact corrected span; the untouched spans retain the original vote.
  const effective: Observation[] = [];
  for (const receipt of acknowledgments) {
    effective.push(...splitReceipt(receipt, amendments.applied));
  }
  return { acknowledgments: effective, duplicates, conflicts: [...conflicts].sort(sorted), ignored, amendments };
}

function checkAmendments(rows: Amendment[], cutoff: number, accepted: Map<string, Observation>,
  targets: Map<string, { leg: Leg; sample: Leg["samples"][number] }>, scope: Scope): Amendments {
  const grouped = new Map<string, Amendment[]>();
  for (const amendment of rows.filter(item => item.delivered <= cutoff)) {
    const group = grouped.get(amendment.id) ?? [];
    group.push(amendment);
    grouped.set(amendment.id, group);
  }
  const applied: AppliedAmendment[] = [];
  const pending: Pending[] = [];
  let duplicates = 0;
  const booked = new Map<string, AppliedAmendment[]>();
  const asPending = (item: Amendment, reason: PendingReason): Pending => {
    const { observed: _observed, ...rest } = item;
    return { ...rest, reason };
  };
  for (const id of [...grouped.keys()].sort(sorted)) {
    const copies = grouped.get(id)!.sort((a, b) => a.delivered - b.delivered);
    const [first, ...rest] = copies;
    const semantic = ({ delivered: _minute, ...body }: Amendment) => encode(body);
    if (rest.some(item => semantic(item) !== semantic(first))) {
      for (const item of copies) {
        pending.push(asPending(item, "conflict"));
      }
      continue;
    }
    duplicates += rest.length;
    const key = first.observer + "/" + first.target;
    const original = accepted.get(key);
    let reason: PendingReason | undefined;
    if (!original) {
      reason = "unknown_target";
    } else if (original.leg !== first.leg || original.item !== first.item) {
      reason = "unknown_target";
    } else if (!scope.observers.get(first.observer)?.pipes.includes(targets.get(sampleKey(first))!.leg.pipe)) {
      reason = "observer_scope";
    } else {
      const sample = targets.get(sampleKey(first))!.sample;
      if (first.from < original.from || first.to > original.to || first.from < sample.from ||
          first.to > sample.to || first.observed < sample.time) {
        reason = "outside_sample";
      } else if (booked.get(key)?.some(item => item.from < first.to && first.from < item.to)) {
        reason = "overlap";
      }
    }
    if (reason) {
      pending.push(asPending(first, reason));
      continue;
    }
    applied.push({ ...first });
    const list = booked.get(key) ?? [];
    list.push(applied[applied.length - 1]);
    booked.set(key, list);
  }
  const order = (a: { id: string }, b: { id: string }) => sorted(a.id, b.id);
  return { applied: applied.sort(order), pending: pending.sort((a, b) => order(a, b) ||
    sorted(a.reason, b.reason)), duplicates };
}
