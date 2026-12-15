import { describe, expect, it } from "vitest";
import {
  AuthorMatchTier,
  compareAuthorMatches,
  highlightQueryForMatch,
  matchPublicationAuthors,
  normalizeAuthorText,
  parseAuthorName,
  parseAuthorQuery,
  scoreParsedAuthor,
  type SearchablePublication,
} from "@/lib/author-search";

describe("normalizeAuthorText", () => {
  it("folds diacritics, normalizes apostrophes, lowercases, and collapses whitespace", () => {
    expect(normalizeAuthorText("  Jacqueline  M  Martín ")).toBe(
      "jacqueline m martin",
    );
    expect(normalizeAuthorText("Loïc Binan")).toBe("loic binan");
    expect(normalizeAuthorText("O’Connor, P.")).toBe("o'connor, p.");
  });
});

describe("parseAuthorName", () => {
  it("parses 'Last, First M.' formats including initials and multi-word surnames", () => {
    expect(parseAuthorName("Li, C.")).toMatchObject({
      surname: "li",
      surnameTokens: ["li"],
      givenTokens: ["c"],
    });
    expect(parseAuthorName("Boggess, S. C.")).toMatchObject({
      surname: "boggess",
      surnameTokens: ["boggess"],
      givenTokens: ["s", "c"],
    });
    expect(parseAuthorName("Fernandez Garcia, M.")).toMatchObject({
      surname: "fernandez garcia",
      surnameTokens: ["fernandez", "garcia"],
      givenTokens: ["m"],
    });
    expect(parseAuthorName("van Velthoven, C. T.")).toMatchObject({
      surname: "van velthoven",
      surnameTokens: ["van", "velthoven"],
      givenTokens: ["c", "t"],
    });
    expect(parseAuthorName("Retallick-Townsley, K.")).toMatchObject({
      surname: "retallick-townsley",
      surnameTokens: ["retallick", "townsley"],
      givenTokens: ["k"],
    });
    expect(parseAuthorName("Tsai, M.-C.")).toMatchObject({
      surname: "tsai",
      surnameTokens: ["tsai"],
      givenTokens: ["m", "c"],
    });
  });

  it("parses 'First [Middle] Last' formats including compact initials, hyphens, and particles", () => {
    expect(parseAuthorName("Daniel H. Geschwind")).toMatchObject({
      surname: "geschwind",
      surnameTokens: ["geschwind"],
      givenTokens: ["daniel", "h"],
    });
    expect(parseAuthorName("F.K. Satterstrom")).toMatchObject({
      surname: "satterstrom",
      surnameTokens: ["satterstrom"],
      givenTokens: ["f", "k"],
    });
    expect(parseAuthorName("Sharmila Banerjee-Basu")).toMatchObject({
      surname: "banerjee-basu",
      surnameTokens: ["banerjee", "basu"],
      givenTokens: ["sharmila"],
    });
    expect(parseAuthorName("Mélanie Dos Santos")).toMatchObject({
      surname: "dos santos",
      surnameTokens: ["dos", "santos"],
      givenTokens: ["melanie"],
    });
    expect(parseAuthorName("Jan van der Berg")).toMatchObject({
      surname: "van der berg",
      surnameTokens: ["van", "der", "berg"],
      givenTokens: ["jan"],
    });
  });

  it("handles generational suffixes and single-token names", () => {
    expect(parseAuthorName("John Smith Jr.")).toMatchObject({
      surname: "smith",
      surnameTokens: ["smith"],
      givenTokens: ["john"],
    });
    expect(parseAuthorName("John Smith, Jr.")).toMatchObject({
      surname: "smith",
      surnameTokens: ["smith"],
      givenTokens: ["john"],
    });
    expect(parseAuthorName("Robert Jones III")).toMatchObject({
      surname: "jones",
      surnameTokens: ["jones"],
      givenTokens: ["robert"],
    });
    expect(parseAuthorName("Consortium")).toMatchObject({
      surname: "consortium",
      surnameTokens: ["consortium"],
      givenTokens: [],
    });
    expect(parseAuthorName("   ")).toMatchObject({
      surname: "",
      surnameTokens: [],
      givenTokens: [],
    });
  });
});

describe("scoreParsedAuthor", () => {
  it("classifies single-token matches across primary, middle, and fallback tiers", () => {
    const q = parseAuthorQuery("li");

    expect(scoreParsedAuthor(parseAuthorName("Li, C."), q, true)?.tier).toBe(
      AuthorMatchTier.PrimaryExactSurname,
    );
    expect(scoreParsedAuthor(parseAuthorName("Jiwen Li"), q, true)?.tier).toBe(
      AuthorMatchTier.PrimaryExactSurname,
    );
    expect(scoreParsedAuthor(parseAuthorName("Liang, L."), q, true)?.tier).toBe(
      AuthorMatchTier.PrimarySurnamePrefix,
    );
    expect(
      scoreParsedAuthor(parseAuthorName("Lijun Cheng"), q, true)?.tier,
    ).toBe(AuthorMatchTier.PrimaryTokenPrefix);
    expect(scoreParsedAuthor(parseAuthorName("Li, X."), q, false)?.tier).toBe(
      AuthorMatchTier.MiddleExactSurname,
    );
    expect(scoreParsedAuthor(parseAuthorName("Liu, J."), q, false)?.tier).toBe(
      AuthorMatchTier.MiddleSurnamePrefix,
    );
    expect(
      scoreParsedAuthor(parseAuthorName("Lijun Cheng"), q, false)?.tier,
    ).toBe(AuthorMatchTier.MiddleTokenPrefix);
    expect(
      scoreParsedAuthor(parseAuthorName("Belinda Wang"), q, true)?.tier,
    ).toBe(AuthorMatchTier.SubstringFallback);
    expect(
      scoreParsedAuthor(parseAuthorName("Jacqueline M Martín"), q, false)?.tier,
    ).toBe(AuthorMatchTier.SubstringFallback);
    expect(
      scoreParsedAuthor(parseAuthorName("Aaron Gordon"), q, true),
    ).toBeNull();
  });

  it("handles hyphenated surnames and multi-word surname particles cleanly", () => {
    const basu = parseAuthorQuery("Basu");
    expect(
      scoreParsedAuthor(parseAuthorName("Sharmila Banerjee-Basu"), basu, true)
        ?.tier,
    ).toBe(AuthorMatchTier.PrimaryExactSurname);

    const velthoven = parseAuthorQuery("Velthoven");
    expect(
      scoreParsedAuthor(
        parseAuthorName("van Velthoven, C. T."),
        velthoven,
        false,
      )?.tier,
    ).toBe(AuthorMatchTier.MiddleExactSurname);

    // Particle alone is a prefix of "van Velthoven", but exact for surname "Van".
    const van = parseAuthorQuery("van");
    expect(
      scoreParsedAuthor(parseAuthorName("van Velthoven, C. T."), van, true)
        ?.tier,
    ).toBe(AuthorMatchTier.PrimarySurnamePrefix);
    expect(scoreParsedAuthor(parseAuthorName("John Van"), van, true)?.tier).toBe(
      AuthorMatchTier.PrimaryExactSurname,
    );
  });

  it("supports multi-word and comma-formatted queries across 'First Last' and 'Last, First'", () => {
    const jinLi = parseAuthorQuery("Jin Li");
    const exactSpace = scoreParsedAuthor(parseAuthorName("Jin Li"), jinLi, true);
    const exactComma = scoreParsedAuthor(
      parseAuthorName("Li, Jin"),
      jinLi,
      true,
    );
    const prefixGiven = scoreParsedAuthor(
      parseAuthorName("Jing Li"),
      jinLi,
      true,
    );

    expect(exactSpace).toEqual({
      tier: AuthorMatchTier.PrimaryExactSurname,
      allExact: true,
    });
    expect(exactComma).toEqual({
      tier: AuthorMatchTier.PrimaryExactSurname,
      allExact: true,
    });
    expect(prefixGiven).toEqual({
      tier: AuthorMatchTier.PrimaryExactSurname,
      allExact: false,
    });
    expect(compareAuthorMatches(exactSpace!, prefixGiven!)).toBeLessThan(0);
    expect(scoreParsedAuthor(parseAuthorName("Li, C."), jinLi, true)).toBeNull();
    expect(
      scoreParsedAuthor(parseAuthorName("Xin Jin"), jinLi, true),
    ).toBeNull();

    const liCommaJ = parseAuthorQuery("Li, J");
    expect(
      scoreParsedAuthor(parseAuthorName("Li, J."), liCommaJ, true),
    ).toEqual({
      tier: AuthorMatchTier.PrimaryExactSurname,
      allExact: true,
    });
    expect(
      scoreParsedAuthor(parseAuthorName("Jiwen Li"), liCommaJ, false),
    ).toEqual({
      tier: AuthorMatchTier.MiddleExactSurname,
      allExact: false,
    });
    expect(
      scoreParsedAuthor(parseAuthorName("Jenny Liu"), liCommaJ, false),
    ).toEqual({
      tier: AuthorMatchTier.MiddleSurnamePrefix,
      allExact: false,
    });
    expect(
      scoreParsedAuthor(parseAuthorName("Li, C."), liCommaJ, true),
    ).toBeNull();
    // Explicit comma query "Li, J" must not match surname "Jin" + given "Lijun".
    expect(
      scoreParsedAuthor(parseAuthorName("Lijun Jin"), liCommaJ, true),
    ).toBeNull();
  });

  it("matches across punctuation/diacritic differences and rejects duplicate-token reuse", () => {
    const withDot = parseAuthorQuery("Daniel H. Geschwind");
    expect(
      scoreParsedAuthor(parseAuthorName("Daniel H Geschwind"), withDot, true)
        ?.tier,
    ).toBe(AuthorMatchTier.PrimaryExactSurname);

    const asciiMartin = parseAuthorQuery("Martin");
    expect(
      scoreParsedAuthor(
        parseAuthorName("Jacqueline M Martín"),
        asciiMartin,
        false,
      )?.tier,
    ).toBe(AuthorMatchTier.MiddleExactSurname);

    const repeated = parseAuthorQuery("li li");
    expect(
      scoreParsedAuthor(parseAuthorName("Li, C."), repeated, true),
    ).toBeNull();
    expect(
      scoreParsedAuthor(parseAuthorName("Li Li"), repeated, true)?.tier,
    ).toBe(AuthorMatchTier.PrimaryExactSurname);
  });
});

describe("matchPublicationAuthors & ranking", () => {
  type PubFixture = SearchablePublication & { id: string; year: number };

  const corpus: PubFixture[] = [
    {
      id: "2026-jacqueline",
      year: 2026,
      authors: ["Aaron Gordon", "B. Two", "Jacqueline M Martín", "Daniel H Geschwind"],
    },
    {
      id: "2026-belinda-lim",
      year: 2026,
      authors: ["Belinda Wang", "A. Two", "Yvonne Lim", "Nevan J. Krogan"],
    },
    {
      id: "2026-liang-first",
      year: 2026,
      authors: ["Liang, L.", "Zhang, S.", "Li, C.", "Duan, J."],
    },
    {
      id: "2026-jiwen-mid",
      year: 2026,
      authors: ["Xinhe Zheng", "Jiwen Li", "Xin Jin"],
    },
    {
      id: "2025-junhao-mid",
      year: 2025,
      authors: ["Lu Wang", "Junhao Li", "Joseph G Gleeson"],
    },
    {
      id: "2024-baldarelli-sub",
      year: 2024,
      authors: ["Richard M Baldarelli", "Cynthia L Smith", "Carol J Bult"],
    },
    {
      id: "2024-lijun-given-mid",
      year: 2024,
      authors: ["First Author", "Lijun Cheng", "Last Author"],
    },
    {
      id: "2023-li-first",
      year: 2023,
      authors: ["Li, C.", "Fleck, J. S.", "Littleboy, J. B.", "Knoblich, J. A."],
    },
    {
      id: "2022-li-last",
      year: 2022,
      authors: ["First Author", "Middle Author", "Wei Li"],
    },
    {
      id: "2021-unmatched",
      year: 2021,
      authors: ["Thomas Rolland", "Thomas Bourgeron"],
    },
  ];

  function rankCorpus(query: string) {
    const parsed = parseAuthorQuery(query);
    return corpus
      .map((pub, originalIndex) => ({
        pub,
        originalIndex,
        match: matchPublicationAuthors(pub, parsed),
      }))
      .filter((x) => x.match !== null)
      .sort((a, b) => {
        const diff = compareAuthorMatches(a.match!, b.match!);
        return diff !== 0 ? diff : a.originalIndex - b.originalIndex;
      });
  }

  it("ranks 'li' with first/last exact -> first/last prefix -> middle exact -> middle prefix -> middle given -> substring fallback, preserving default order within tiers", () => {
    const ranked = rankCorpus("li");
    expect(ranked.map((r) => r.pub.id)).toEqual([
      "2023-li-first", // Tier 1: first author exact surname ("Li, C.")
      "2022-li-last", // Tier 1: last author exact surname ("Wei Li")
      "2026-liang-first", // Tier 2: first author surname prefix ("Liang, L.")
      "2026-jiwen-mid", // Tier 4: middle author exact surname (2026)
      "2025-junhao-mid", // Tier 4: middle author exact surname (2025)
      "2026-belinda-lim", // Tier 5: middle author surname prefix ("Yvonne Lim")
      "2024-lijun-given-mid", // Tier 6: middle author given-name prefix ("Lijun Cheng")
      "2026-jacqueline", // Tier 7: fallback substring (2026)
      "2024-baldarelli-sub", // Tier 7: fallback substring (2024)
    ]);
    expect(ranked[0].match?.bestAuthor).toBe("Li, C.");
    expect(ranked[5].match?.bestAuthor).toBe("Yvonne Lim");
    expect(ranked[7].match?.bestAuthor).toBe("Jacqueline M Martín");
  });

  it("does not match multi-word queries across two separate authors on the same paper", () => {
    const ranked = rankCorpus("Jin Li");
    // 2026-jiwen-mid has "Jiwen Li" and "Xin Jin" as separate authors -> must NOT match.
    expect(ranked.map((r) => r.pub.id)).toEqual([]);
  });

  it("supports single-author papers and firstAuthor/lastAuthor fallback when authors array is empty", () => {
    const single = matchPublicationAuthors({ authors: ["Li, C."] }, "li");
    expect(single?.tier).toBe(AuthorMatchTier.PrimaryExactSurname);

    const fallback = matchPublicationAuthors(
      { authors: [], firstAuthor: "Doe, J.", lastAuthor: "Wei Li" },
      "li",
    );
    expect(fallback).toMatchObject({
      tier: AuthorMatchTier.PrimaryExactSurname,
      bestAuthor: "Wei Li",
    });
  });
});

describe("highlightQueryForMatch", () => {
  it("preserves raw query when it directly matches the best author, else returns bestAuthor lowercased", () => {
    const directMatch = matchPublicationAuthors(
      { authors: ["Li, C.", "Knoblich, J. A."] },
      "li",
    );
    expect(highlightQueryForMatch("Li", directMatch)).toBe("li");

    const crossFormatMatch = matchPublicationAuthors(
      { authors: ["Xinhe Zheng", "Jiwen Li", "Xin Jin"] },
      "Li, J",
    );
    expect(highlightQueryForMatch("Li, J", crossFormatMatch)).toBe("jiwen li");

    const diacriticMatch = matchPublicationAuthors(
      { authors: ["Aaron Gordon", "Jacqueline M Martín", "Daniel H Geschwind"] },
      "Martin",
    );
    expect(highlightQueryForMatch("Martin", diacriticMatch)).toBe(
      "jacqueline m martín",
    );

    expect(highlightQueryForMatch("", directMatch)).toBe("");
    expect(highlightQueryForMatch("li", null)).toBe("");
  });
});
