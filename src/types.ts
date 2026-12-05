/** Every source. A lookup reports each one exactly once, in this order. */
export const SOURCE_IDS = ["ndl", "openlibrary", "aozora", "gutenberg", "ndl_digital", "owned", "calil"] as const;

export type SourceId = (typeof SOURCE_IDS)[number];

/**
 * Outcome of asking one source. `not_found` is the only status that means
 * "the source answered and has nothing". Every other non-found status means
 * the answer is unknown and must never be reported as an absence.
 */
export type SourceStatus = "found" | "not_found" | "partial" | "error" | "rate_limited" | "skipped";

export interface SourceReport {
  source: SourceId;
  status: SourceStatus;
  fetchedAt: string;
  detail?: string;
  /**
   * Set only on a `skipped` source that does not bear on this work. A skipped
   * source without it was not checked, and its answer is unknown.
   */
  applicable?: false;
}

export type Lang = "ja" | "en" | "other";

export interface Edition {
  isbn13?: string;
  title: string;
  authors: string[];
  publisher?: string;
  year?: number;
  lang: Lang;
  /** Title of the work this edition translates, when the catalogue states it. */
  originalTitle?: string;
  source: SourceId;
  url?: string;
}

/** How sure we are that an edition belongs to the requested work. */
export type Confidence = "isbn" | "title_author" | "candidate";

export interface MatchedEdition extends Edition {
  confidence: Confidence;
}

export type LibraryState =
  | "available"
  | "in_library_only"
  | "held_unknown_state"
  | "on_loan"
  | "reserved"
  | "not_held"
  | "closed"
  | "other";

/**
 * How a National Diet Library digitized copy can be read. `unknown` means NDL
 * stated no access level we recognise; it never means the copy is unavailable.
 */
export type NdlAccess = "internet" | "personal_transmission" | "library_transmission" | "ndl_onsite" | "unknown";

export type ReadOption =
  | {
      kind: "owned";
      title: string;
      url?: string;
      source: "owned";
      /** `series_volume`: you own a volume or issue of it, and the query named none. */
      match: "isbn" | "asin" | "exact_title_author" | "series_volume";
      fetchedAt: string;
    }
  | {
      kind: "public_domain";
      title: string;
      lang: Lang;
      url: string;
      formats: string[];
      source: "aozora" | "gutenberg";
      basis: string;
      fetchedAt: string;
    }
  | {
      kind: "ndl_digital";
      title: string;
      volume?: string;
      publisher?: string;
      year?: number;
      lang: Lang;
      pid: string;
      url: string;
      access: NdlAccess;
      /** Who can read it this way, and where. */
      note: string;
      /** NDL's own `dcterms:accessRights` values for this copy. */
      rawAccess: string[];
      source: "ndl_digital";
      fetchedAt: string;
    }
  | {
      kind: "library";
      isbn13: string;
      lang: Lang;
      systemId: string;
      branch: string;
      state: LibraryState;
      rawState: string;
      reserveUrl?: string;
      calilUrl: string;
      source: "calil";
      fetchedAt: string;
    };

export interface Recommendation {
  today?: ReadOption;
  wait?: ReadOption;
  reason: string;
}

export interface ReadPlan {
  query: string;
  work?: { title: string; authors: string[] };
  editions: MatchedEdition[];
  options: ReadOption[];
  recommendation: Recommendation;
  sources: SourceReport[];
  notes: string[];
  attribution: string[];
}
