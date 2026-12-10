import { sorted } from "../contracts/scalar.js";
import { saved } from "./audit.js";

interface Window {
  from: number;
  to: number;
}

function merge(ranges: Window[]): Window[] {
  const result: Window[] = [];
  for (const next of ranges.sort((a, b) => a.from - b.from || a.to - b.to)) {
    const last = result.at(-1);
    if (last && last.to >= next.from) {
      last.to = Math.max(last.to, next.to);
    } else {
      result.push({ ...next });
    }
  }
  return result;
}

export interface RecheckRow {
  pipe: string;
  zone: string;
  from: number;
  to: number;
  retained: Window[];
  recheck: Window[];
}

export interface PendingSupplement {
  id: string;
  target: string;
  observer: string;
  leg: string;
  item: string;
  from: number;
  to: number;
  reason: string;
}

/**
 * Re-reads a signed archive and separates the sub-ranges that still hold
 * evidence (retained) from the exact sub-ranges that need another field visit
 * (recheck). Supplements lacking a clear pointer to an acknowledged receipt
 * stay pending and never silently extend the old coverage.
 */
export async function recheck(archive: string) {
  const { report, checksum } = await saved(archive);
  const rows: RecheckRow[] = report.zones.map(zone => {
    const retained: Window[] = [];
    const revisit: Window[] = [];
    for (const piece of zone.pieces) {
      if (piece.state === "covered") {
        retained.push({ from: piece.from, to: piece.to });
      } else {
        revisit.push({ from: piece.from, to: piece.to });
      }
    }
    return { pipe: zone.pipe, zone: zone.zone, from: zone.from, to: zone.to,
      retained: merge(retained), recheck: merge(revisit) };
  }).sort((a, b) => sorted(a.pipe, b.pipe) || sorted(a.zone, b.zone));
  const pending: PendingSupplement[] = report.witnesses.amendments.pending
    .map(({ id, target, observer, leg, item, from, to, reason }) =>
      ({ id, target, observer, leg, item, from, to, reason }))
    .sort((a, b) => sorted(a.id, b.id) || sorted(a.reason, b.reason));
  return { format: "survey-recheck/1", audit: checksum, cutoff: report.cutoff, rows, pending };
}
