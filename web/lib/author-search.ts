/**
 * Structured author name parsing, matching, and relevance ranking for the
 * Publications author search filter.
 *
 * Handles both "Last, First M." and "First [Middle] Last" formats, as well as
 * single-token names, hyphenated surnames, multi-word surname particles
 * (e.g. "van Velthoven", "Dos Santos"), initials, generational suffixes, and
 * diacritics.
 */

export const AuthorMatchTier = {
  /** First or last author: exact surname match. */
  PrimaryExactSurname: 1,
  /** First or last author: surname prefix match (e.g. "li" -> "Liang, L."). */
  PrimarySurnamePrefix: 2,
  /** First or last author: given-name or other token prefix match. */
  PrimaryTokenPrefix: 3,
  /** Middle author: exact surname match. */
  MiddleExactSurname: 4,
  /** Middle author: surname prefix match (e.g. "li" -> "Liu, J."). */
  MiddleSurnamePrefix: 5,
  /** Middle author: given-name or other token prefix match. */
  MiddleTokenPrefix: 6,
  /** Fallback substring match anywhere inside an author name. */
  SubstringFallback: 7,
} as const;

export type AuthorMatchTierValue =
  (typeof AuthorMatchTier)[keyof typeof AuthorMatchTier];

export interface ParsedAuthorName {
  raw: string;
  /** Diacritic-folded, lowercased, whitespace-collapsed full string. */
  normalized: string;
  /** Normalized surname (may contain spaces or hyphens). */
  surname: string;
  /** Individual surname tokens (split on whitespace, punctuation, and hyphens). */
  surnameTokens: string[];
  /** Individual given/middle/initial tokens. */
  givenTokens: string[];
  /** All tokens across the name (surname, given, and any suffix tokens). */
  allTokens: string[];
}

export interface ParsedAuthorQuery {
  raw: string;
  normalized: string;
  hasComma: boolean;
  beforeComma: string;
  afterComma: string;
  surnameTokens: string[];
  givenTokens: string[];
  tokens: string[];
}

export interface AuthorMatchScore {
  tier: AuthorMatchTierValue;
  /** True when every query token matched its author token exactly (not only as a prefix). */
  allExact: boolean;
}

export interface PublicationAuthorMatch extends AuthorMatchScore {
  /** Index of the highest-ranked matching author in the searched author list. */
  bestAuthorIndex: number;
  /** Raw string of the highest-ranked matching author. */
  bestAuthor: string;
}

const COMBINING_MARKS_RE = /[\u0300-\u036f]/g;
const TOKEN_SPLIT_RE = /[\s.,;:\-/]+/;

const GENERATIONAL_SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv", "v"]);

const SURNAME_PARTICLES = new Set([
  "van",
  "von",
  "de",
  "del",
  "della",
  "di",
  "da",
  "dos",
  "das",
  "du",
  "la",
  "le",
  "der",
  "den",
  "ter",
  "ten",
  "st",
  "el",
  "bin",
]);

/** Fold diacritics, lowercase, collapse whitespace, and trim. */
export function normalizeAuthorText(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(COMBINING_MARKS_RE, "")
    .replace(/\u2019/g, "'")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function tokenize(normalized: string): string[] {
  if (!normalized) return [];
  return normalized.split(TOKEN_SPLIT_RE).filter(Boolean);
}

function stripEdgePeriods(s: string): string {
  return s.replace(/^\.+|\.+$/g, "").trim();
}

function parseSpaceFormat(
  raw: string,
  textToParse: string,
  fullNormalized: string = textToParse,
  extraSuffixTokens: string[] = [],
): ParsedAuthorName {
  const words = textToParse.split(" ").filter(Boolean);
  const suffixTokens = [...extraSuffixTokens];

  while (words.length > 1) {
    const tailClean = stripEdgePeriods(words[words.length - 1]);
    if (GENERATIONAL_SUFFIXES.has(tailClean)) {
      suffixTokens.unshift(tailClean);
      words.pop();
    } else {
      break;
    }
  }

  if (words.length === 0) {
    return {
      raw,
      normalized: fullNormalized,
      surname: "",
      surnameTokens: [],
      givenTokens: [],
      allTokens: suffixTokens,
    };
  }

  if (words.length === 1) {
    const surname = stripEdgePeriods(words[0]) || words[0];
    const surnameTokens = tokenize(words[0]);
    return {
      raw,
      normalized: fullNormalized,
      surname,
      surnameTokens,
      givenTokens: [],
      allTokens: [...surnameTokens, ...suffixTokens],
    };
  }

  let surnameStart = words.length - 1;
  while (surnameStart > 1) {
    const prevClean = stripEdgePeriods(words[surnameStart - 1]);
    if (SURNAME_PARTICLES.has(prevClean)) {
      surnameStart -= 1;
    } else {
      break;
    }
  }

  const surnameRaw = words.slice(surnameStart).join(" ");
  const givenRaw = words.slice(0, surnameStart).join(" ");
  const surname = stripEdgePeriods(surnameRaw) || surnameRaw;
  const surnameTokens = tokenize(surnameRaw);
  const givenTokens = tokenize(givenRaw);

  return {
    raw,
    normalized: fullNormalized,
    surname,
    surnameTokens,
    givenTokens,
    allTokens: [...givenTokens, ...surnameTokens, ...suffixTokens],
  };
}

/**
 * Parse an author name in either "Last, First M." or "First [Middle] Last"
 * (or single-token) format into normalized surname and given-name components.
 */
export function parseAuthorName(raw: string): ParsedAuthorName {
  const normalized = normalizeAuthorText(raw);
  if (!normalized) {
    return {
      raw,
      normalized: "",
      surname: "",
      surnameTokens: [],
      givenTokens: [],
      allTokens: [],
    };
  }

  const commaIdx = normalized.indexOf(",");
  if (commaIdx !== -1) {
    const before = normalized.slice(0, commaIdx).trim();
    const after = normalized.slice(commaIdx + 1).trim();
    const afterClean = stripEdgePeriods(after);

    // "John Smith, Jr." -> generational suffix after comma, not "Last, First".
    if (
      before.includes(" ") &&
      afterClean.length > 0 &&
      GENERATIONAL_SUFFIXES.has(afterClean)
    ) {
      return parseSpaceFormat(raw, before, normalized, [afterClean]);
    }

    const surname = stripEdgePeriods(before) || before;
    const surnameTokens = tokenize(before);
    const givenTokens = tokenize(after);
    return {
      raw,
      normalized,
      surname,
      surnameTokens,
      givenTokens,
      allTokens: [...surnameTokens, ...givenTokens],
    };
  }

  return parseSpaceFormat(raw, normalized);
}

/** Pre-parse an author search query once before scoring a list of publications. */
export function parseAuthorQuery(raw: string): ParsedAuthorQuery {
  const normalized = normalizeAuthorText(raw);
  const commaIdx = normalized.indexOf(",");
  if (commaIdx !== -1) {
    const beforeComma = stripEdgePeriods(normalized.slice(0, commaIdx));
    const afterComma = normalized.slice(commaIdx + 1).trim();
    return {
      raw,
      normalized,
      hasComma: true,
      beforeComma,
      afterComma,
      surnameTokens: tokenize(beforeComma),
      givenTokens: tokenize(afterComma),
      tokens: tokenize(normalized),
    };
  }

  return {
    raw,
    normalized,
    hasComma: false,
    beforeComma: "",
    afterComma: "",
    surnameTokens: [],
    givenTokens: [],
    tokens: tokenize(normalized),
  };
}

interface TaggedToken {
  text: string;
  isSurname: boolean;
  isParticle: boolean;
}

interface TokenAssignmentResult {
  matched: boolean;
  allExact: boolean;
  /** Number of distinct surname tokens matched. */
  surnameMatches: number;
  /** Number of non-particle surname tokens matched exactly. */
  exactNonParticleSurnameMatches: number;
  /** True if every matched surname token was an exact match. */
  allSurnameMatchesExact: boolean;
}

const MAX_BACKTRACK_TOKENS = 8;

function compareAssignments(
  a: TokenAssignmentResult,
  b: TokenAssignmentResult,
): number {
  const aRank = assignmentQualityRank(a);
  const bRank = assignmentQualityRank(b);
  if (aRank !== bRank) return aRank - bRank;
  if (a.allExact !== b.allExact) return a.allExact ? -1 : 1;
  return 0;
}

function assignmentQualityRank(r: TokenAssignmentResult): number {
  if (
    r.surnameMatches > 0 &&
    r.allSurnameMatchesExact &&
    r.exactNonParticleSurnameMatches > 0
  ) {
    return 1;
  }
  if (r.surnameMatches > 0) return 2;
  return 3;
}

/**
 * Find the best injective prefix-matching assignment of `queryTokens` to
 * `candidates` (each candidate token used at most once).
 */
function findBestTokenAssignment(
  queryTokens: string[],
  candidates: TaggedToken[],
): TokenAssignmentResult | null {
  if (queryTokens.length === 0) {
    return {
      matched: true,
      allExact: true,
      surnameMatches: 0,
      exactNonParticleSurnameMatches: 0,
      allSurnameMatchesExact: true,
    };
  }
  if (queryTokens.length > candidates.length) return null;

  // For unusually long pasted queries, use deterministic longest-first greedy
  // matching (optimal for prefix containment) to bound worst-case work.
  if (queryTokens.length > MAX_BACKTRACK_TOKENS) {
    const sorted = [...queryTokens].sort((a, b) => b.length - a.length);
    const used = new Array<boolean>(candidates.length).fill(false);
    let allExact = true;
    let surnameMatches = 0;
    let exactNonParticleSurnameMatches = 0;
    let allSurnameMatchesExact = true;

    for (const qt of sorted) {
      let chosen = -1;
      for (let j = 0; j < candidates.length; j++) {
        if (used[j] || !candidates[j].text.startsWith(qt)) continue;
        if (chosen === -1) {
          chosen = j;
        } else {
          const curExact = candidates[j].text === qt;
          const prevExact = candidates[chosen].text === qt;
          if (
            (candidates[j].isSurname && !candidates[chosen].isSurname) ||
            (candidates[j].isSurname === candidates[chosen].isSurname &&
              curExact &&
              !prevExact)
          ) {
            chosen = j;
          }
        }
      }
      if (chosen === -1) return null;
      used[chosen] = true;
      const cand = candidates[chosen];
      const exact = cand.text === qt;
      if (!exact) allExact = false;
      if (cand.isSurname) {
        surnameMatches += 1;
        if (!exact) allSurnameMatchesExact = false;
        if (exact && !cand.isParticle) exactNonParticleSurnameMatches += 1;
      }
    }

    return {
      matched: true,
      allExact,
      surnameMatches,
      exactNonParticleSurnameMatches,
      allSurnameMatchesExact,
    };
  }

  const used = new Array<boolean>(candidates.length).fill(false);
  let best: TokenAssignmentResult | null = null;

  const search = (
    qi: number,
    allExact: boolean,
    surnameMatches: number,
    exactNonParticleSurnameMatches: number,
    allSurnameMatchesExact: boolean,
  ) => {
    if (qi === queryTokens.length) {
      const result: TokenAssignmentResult = {
        matched: true,
        allExact,
        surnameMatches,
        exactNonParticleSurnameMatches,
        allSurnameMatchesExact,
      };
      if (!best || compareAssignments(result, best) < 0) {
        best = result;
      }
      return;
    }

    const qt = queryTokens[qi];
    for (let j = 0; j < candidates.length; j++) {
      if (used[j]) continue;
      const cand = candidates[j];
      if (!cand.text.startsWith(qt)) continue;

      const exact = cand.text === qt;
      used[j] = true;
      search(
        qi + 1,
        allExact && exact,
        surnameMatches + (cand.isSurname ? 1 : 0),
        exactNonParticleSurnameMatches +
          (cand.isSurname && exact && !cand.isParticle ? 1 : 0),
        allSurnameMatchesExact && (!cand.isSurname || exact),
      );
      used[j] = false;

      // Early exit if we already found the highest possible assignment.
      if (best && assignmentQualityRank(best) === 1 && best.allExact) {
        return;
      }
    }
  };

  search(0, true, 0, 0, true);
  return best;
}

function tierFor(
  quality: "exactSurname" | "surnamePrefix" | "tokenPrefix",
  isPrimary: boolean,
): AuthorMatchTierValue {
  if (quality === "exactSurname") {
    return isPrimary
      ? AuthorMatchTier.PrimaryExactSurname
      : AuthorMatchTier.MiddleExactSurname;
  }
  if (quality === "surnamePrefix") {
    return isPrimary
      ? AuthorMatchTier.PrimarySurnamePrefix
      : AuthorMatchTier.MiddleSurnamePrefix;
  }
  return isPrimary
    ? AuthorMatchTier.PrimaryTokenPrefix
    : AuthorMatchTier.MiddleTokenPrefix;
}

/**
 * Score a single parsed author against a pre-parsed query.
 * Returns null if the author does not match.
 */
export function scoreParsedAuthor(
  parsed: ParsedAuthorName,
  query: ParsedAuthorQuery,
  isPrimary: boolean,
): AuthorMatchScore | null {
  if (!query.normalized || !parsed.normalized) return null;

  // 1. Comma-formatted query: "Last, First" (e.g. "Li, J", "Fernandez Garcia, M.")
  if (query.hasComma && query.surnameTokens.length > 0) {
    const surnameCandidates: TaggedToken[] = parsed.surnameTokens.map((t) => ({
      text: t,
      isSurname: true,
      isParticle: SURNAME_PARTICLES.has(t),
    }));
    const givenCandidates: TaggedToken[] = parsed.givenTokens.map((t) => ({
      text: t,
      isSurname: false,
      isParticle: false,
    }));

    const surnameMatch = findBestTokenAssignment(
      query.surnameTokens,
      surnameCandidates,
    );
    const givenMatch = findBestTokenAssignment(
      query.givenTokens,
      givenCandidates,
    );

    if (surnameMatch && givenMatch) {
      const exactFullSurname = query.beforeComma === parsed.surname;
      const exactSurname =
        exactFullSurname ||
        (surnameMatch.allSurnameMatchesExact &&
          (surnameMatch.surnameMatches === parsed.surnameTokens.length ||
            surnameMatch.exactNonParticleSurnameMatches > 0));
      return {
        tier: tierFor(
          exactSurname ? "exactSurname" : "surnamePrefix",
          isPrimary,
        ),
        allExact: surnameMatch.allExact && givenMatch.allExact,
      };
    }

    if (parsed.normalized.includes(query.normalized)) {
      return { tier: AuthorMatchTier.SubstringFallback, allExact: false };
    }
    return null;
  }

  // 2. Single-token query (e.g. "li", "geschwind", "daniel")
  if (query.tokens.length === 1) {
    const qt = query.tokens[0];
    if (
      query.normalized === parsed.surname ||
      qt === parsed.surname ||
      parsed.surnameTokens.some((t) => t === qt && !SURNAME_PARTICLES.has(t))
    ) {
      return { tier: tierFor("exactSurname", isPrimary), allExact: true };
    }
    if (
      parsed.surname.startsWith(qt) ||
      parsed.surnameTokens.some((t) => t.startsWith(qt))
    ) {
      return { tier: tierFor("surnamePrefix", isPrimary), allExact: false };
    }
    if (parsed.givenTokens.some((t) => t.startsWith(qt))) {
      const exactGiven = parsed.givenTokens.some((t) => t === qt);
      return { tier: tierFor("tokenPrefix", isPrimary), allExact: exactGiven };
    }
    if (parsed.normalized.includes(query.normalized)) {
      return { tier: AuthorMatchTier.SubstringFallback, allExact: false };
    }
    return null;
  }

  // 3. Multi-token space-separated query (e.g. "Jin Li", "Daniel Geschwind", "van Velthoven")
  if (query.tokens.length >= 2) {
    if (query.normalized === parsed.surname) {
      return { tier: tierFor("exactSurname", isPrimary), allExact: true };
    }
    if (parsed.surname.startsWith(query.normalized)) {
      return { tier: tierFor("surnamePrefix", isPrimary), allExact: false };
    }

    const candidates: TaggedToken[] = [
      ...parsed.surnameTokens.map((t) => ({
        text: t,
        isSurname: true,
        isParticle: SURNAME_PARTICLES.has(t),
      })),
      ...parsed.givenTokens.map((t) => ({
        text: t,
        isSurname: false,
        isParticle: false,
      })),
    ];
    // Include any suffix tokens that were kept in allTokens beyond surname + given.
    const extraCount =
      parsed.allTokens.length -
      parsed.surnameTokens.length -
      parsed.givenTokens.length;
    if (extraCount > 0) {
      for (
        let i = parsed.allTokens.length - extraCount;
        i < parsed.allTokens.length;
        i++
      ) {
        candidates.push({
          text: parsed.allTokens[i],
          isSurname: false,
          isParticle: false,
        });
      }
    }

    const assignment = findBestTokenAssignment(query.tokens, candidates);
    if (assignment) {
      const exactSurname =
        assignment.surnameMatches > 0 &&
        assignment.allSurnameMatchesExact &&
        (assignment.surnameMatches === parsed.surnameTokens.length ||
          assignment.exactNonParticleSurnameMatches > 0);
      if (exactSurname) {
        return {
          tier: tierFor("exactSurname", isPrimary),
          allExact: assignment.allExact,
        };
      }
      if (assignment.surnameMatches > 0) {
        return {
          tier: tierFor("surnamePrefix", isPrimary),
          allExact: assignment.allExact,
        };
      }
      return {
        tier: tierFor("tokenPrefix", isPrimary),
        allExact: assignment.allExact,
      };
    }

    if (parsed.normalized.includes(query.normalized)) {
      return { tier: AuthorMatchTier.SubstringFallback, allExact: false };
    }
    return null;
  }

  // 4. Punctuation-only query fallback
  if (parsed.normalized.includes(query.normalized)) {
    return { tier: AuthorMatchTier.SubstringFallback, allExact: false };
  }
  return null;
}

/** Compare two author match scores (negative means `a` ranks higher than `b`). */
export function compareAuthorMatches(
  a: AuthorMatchScore,
  b: AuthorMatchScore,
): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.allExact !== b.allExact) return a.allExact ? -1 : 1;
  return 0;
}

export interface SearchablePublication {
  authors: string[];
  firstAuthor?: string | null;
  lastAuthor?: string | null;
}

/**
 * Evaluate a publication's authors against a query and return the highest-ranked
 * author match, or null if no author matches.
 */
export function matchPublicationAuthors(
  pub: SearchablePublication,
  query: string | ParsedAuthorQuery,
): PublicationAuthorMatch | null {
  const parsedQuery =
    typeof query === "string" ? parseAuthorQuery(query) : query;
  if (!parsedQuery.normalized) return null;

  let list = pub.authors;
  if (list.length === 0) {
    const fallback: string[] = [];
    if (pub.firstAuthor) fallback.push(pub.firstAuthor);
    if (pub.lastAuthor && pub.lastAuthor !== pub.firstAuthor) {
      fallback.push(pub.lastAuthor);
    }
    list = fallback;
  }

  let best: PublicationAuthorMatch | null = null;
  for (let i = 0; i < list.length; i++) {
    const rawAuthor = list[i];
    const isPrimary = i === 0 || i === list.length - 1;
    const score = scoreParsedAuthor(
      parseAuthorName(rawAuthor),
      parsedQuery,
      isPrimary,
    );
    if (!score) continue;
    if (!best || compareAuthorMatches(score, best) < 0) {
      best = {
        ...score,
        bestAuthorIndex: i,
        bestAuthor: rawAuthor,
      };
    }
  }

  return best;
}

/**
 * Compute the lowercased substring query to pass to PublicationCard /
 * AuthorListLine so the matched author is highlighted (and auto-expanded when
 * collapsed in the middle of a long author list).
 *
 * When the user's raw query is already a substring of the best matched author
 * (the common case for single-token queries like "li" or "Geschwind"), return
 * the trimmed lowercased raw query so all matching authors on the card receive
 * highlights. When the match crossed formatting or diacritic boundaries (e.g.
 * "Li, J" matching "Jiwen Li", "Jin Li" matching "Li, Jin", or "Martin"
 * matching "Martín"), fall back to the matched author's full lowercased name so
 * AuthorListLine still highlights and expands to reveal it.
 */
export function highlightQueryForMatch(
  rawQuery: string,
  match: PublicationAuthorMatch | null,
): string {
  const trimmed = rawQuery.trim().toLowerCase();
  if (!trimmed || !match) return "";
  if (match.bestAuthor.toLowerCase().includes(trimmed)) {
    return trimmed;
  }
  return match.bestAuthor.toLowerCase();
}
