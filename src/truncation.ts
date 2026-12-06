import type { SourceStatus } from "./types.js";

export interface TruncationCheck {
  /** Number of upstream candidates actually examined. */
  examined: number;
  /** Total upstream candidates, or undefined when the source does not report a total. */
  total?: number;
  /** Cap applied to this lookup; used only when `total` is unknown. */
  cap?: number;
  /** Plural label for the candidates (e.g. "hits", "ISBNs", "titles", "authors"). */
  unit: string;
}

export interface AdjustedStatus {
  status: SourceStatus;
  detail?: string;
  truncated: boolean;
}

/**
 * Downgrades `found` / `not_found` to `partial` whenever upstream had more
 * candidates than were examined (or hit a cap with an unknown total), while
 * preserving `error` and `rate_limited`.
 */
export function applyTruncation(
  status: SourceStatus,
  checks: TruncationCheck | TruncationCheck[],
  existingDetail?: string,
): AdjustedStatus {
  const list = Array.isArray(checks) ? checks : [checks];
  const notes: string[] = [];
  for (const { examined, total, cap, unit } of list) {
    if (total !== undefined) {
      if (total > examined) {
        notes.push(`examined ${examined} of ${total} ${unit} (${total - examined} left out)`);
      }
    } else if (cap !== undefined && examined >= cap) {
      notes.push(`examined ${examined} ${unit} (more than ${examined} possible; total unknown)`);
    }
  }
  if (notes.length === 0) {
    return { status, detail: existingDetail, truncated: false };
  }
  const nextStatus: SourceStatus = status === "error" || status === "rate_limited" ? status : "partial";
  const detail = [...notes, existingDetail].filter(Boolean).join("; ");
  return { status: nextStatus, detail, truncated: true };
}
