import { describe, expect, it } from "vitest";
import {
  datasetHref,
  datasetLabel,
  formatPvalue,
  formatTableName,
  slugFromLabel,
} from "@/lib/dataset-format";

describe("formatTableName", () => {
  it("prefers mediumLabel when provided", () => {
    expect(formatTableName("some_raw_table", "Curated Medium Label")).toBe(
      "Curated Medium Label",
    );
  });

  it("title-cases tableName when mediumLabel is null, undefined, or empty", () => {
    expect(formatTableName("scz_risk_arrayed_rnaseq", null)).toBe(
      "Scz Risk Arrayed Rnaseq",
    );
    expect(formatTableName("wamsley_autism_deg")).toBe("Wamsley Autism Deg");
    expect(formatTableName("my_table", "")).toBe("My Table");
  });
});

describe("datasetLabel", () => {
  it("follows medium -> short -> table_name precedence for snake_case and camelCase", () => {
    expect(
      datasetLabel({
        table_name: "tbl",
        short_label: "Short",
        medium_label: "Medium",
      }),
    ).toBe("Medium");
    expect(
      datasetLabel({
        table_name: "tbl",
        short_label: "Short",
        medium_label: null,
      }),
    ).toBe("Short");
    expect(
      datasetLabel({
        table_name: "tbl",
        short_label: null,
        medium_label: null,
      }),
    ).toBe("tbl");
    expect(
      datasetLabel({
        tableName: "tblCamel",
        shortLabel: "ShortCamel",
        mediumLabel: null,
      }),
    ).toBe("ShortCamel");
  });
});

describe("slugFromLabel", () => {
  it("replaces whitespace runs with underscores", () => {
    expect(slugFromLabel("SCZ Risk   Arrayed")).toBe("SCZ_Risk_Arrayed");
  });
});

describe("datasetHref", () => {
  it("uses short label slug when available and falls back to table name", () => {
    expect(
      datasetHref({
        table_name: "tbl_a",
        short_label: "My Study 2026",
      }),
    ).toBe("/full-datasets?select=My_Study_2026");

    expect(
      datasetHref({
        tableName: "tbl_b",
        shortLabel: null,
      }),
    ).toBe("/full-datasets?select=tbl_b");
  });

  it("supports the open query param and URL-encodes special characters", () => {
    expect(
      datasetHref(
        { tableName: "tbl_c", shortLabel: "Study + A/B" },
        "open",
      ),
    ).toBe("/full-datasets?open=Study_%2B_A%2FB");
  });
});

describe("formatPvalue", () => {
  it("returns em dash for null, undefined, and NaN", () => {
    expect(formatPvalue(null)).toBe("—");
    expect(formatPvalue(undefined)).toBe("—");
    expect(formatPvalue(Number.NaN)).toBe("—");
  });

  it("returns < 1e-300 for zero and sub-underflow values", () => {
    expect(formatPvalue(0)).toBe("< 1e-300");
    expect(formatPvalue(1e-320)).toBe("< 1e-300");
  });

  it("formats values below 0.001 in scientific notation", () => {
    expect(formatPvalue(0.0001234)).toBe("1.234e-4");
    expect(formatPvalue(0.0001234, 3)).toBe("1.23e-4");
  });

  it("formats values >= 0.001 with significant precision", () => {
    expect(formatPvalue(0.01234)).toBe("0.01234");
    expect(formatPvalue(0.01234, 3)).toBe("0.0123");
    expect(formatPvalue(0.5)).toBe("0.5000");
  });
});
