import { test, expect } from "@playwright/test";

test.describe("M4 E2E coverage", () => {
  test("/download uses human-readable assayTypes labels and TOC anchors resolve to sections", async ({
    page,
    request,
  }) => {
    const typesRes = await request.get("/api/assay-types");
    expect(typesRes.status()).toBe(200);
    const { assayTypes } = (await typesRes.json()) as {
      assayTypes: Record<string, string>;
    };

    await page.goto("/download");
    const groupHeaders = page.locator('[id^="assay-group-"]');
    await expect(groupHeaders.first()).toBeVisible();

    const groupCount = await groupHeaders.count();
    expect(groupCount).toBeGreaterThan(1);

    let verifiedHumanLabel = false;
    for (let i = 0; i < groupCount; i++) {
      const header = groupHeaders.nth(i);
      const id = (await header.getAttribute("id")) ?? "";
      const assayKey = id.replace(/^assay-group-/, "");
      const pillText = ((await header.locator("span").first().textContent()) ?? "").trim();
      const expectedLabel = assayKey === "_other" ? "Other" : assayTypes[assayKey];
      if (expectedLabel) {
        expect(pillText.toUpperCase()).toBe(expectedLabel.toUpperCase());
        if (expectedLabel !== assayKey) {
          verifiedHumanLabel = true;
        }
      }
    }
    expect(verifiedHumanLabel).toBe(true);

    // TOC anchor navigation resolves to a matching #download-<tableName> section
    const toc = page.getByRole("navigation", { name: "Datasets" });
    await expect(toc).toBeVisible();
    const tocButtons = toc.getByRole("button");
    const btnCount = await tocButtons.count();
    expect(btnCount).toBeGreaterThan(0);

    const targetBtn = tocButtons.nth(Math.min(2, btnCount - 1));
    const btnText = ((await targetBtn.textContent()) ?? "").trim();
    await targetBtn.click();

    const matchingRow = page
      .locator('[id^="download-"]')
      .filter({ hasText: btnText.slice(0, Math.min(20, btnText.length)) })
      .first();
    await expect(matchingRow).toBeVisible();
  });

  test("/regions renders brain view tabs, source chips, and region panel (or clean 404 when disabled)", async ({
    page,
  }) => {
    const response = await page.goto("/regions");
    expect(response).not.toBeNull();
    const status = response!.status();
    expect([200, 404]).toContain(status);

    if (status === 404) {
      await expect(page.locator("header")).toBeVisible();
      await expect(page.locator("footer")).toBeVisible();
      await expect(
        page.getByRole("heading", { name: "Page not found" }),
      ).toBeVisible();
      return;
    }

    // Wait for client dataset load to finish
    await expect(page.getByText("Loading datasets…")).toBeHidden({
      timeout: 15_000,
    });

    // Brain view tabs: Human / Mouse
    const tablist = page.getByRole("tablist", { name: "Brain" });
    await expect(tablist).toBeVisible();
    const humanTab = tablist.getByRole("tab", { name: "Human" });
    const mouseTab = tablist.getByRole("tab", { name: "Mouse" });
    await expect(humanTab).toHaveAttribute("aria-selected", "true");

    await mouseTab.click();
    await expect(mouseTab).toHaveAttribute("aria-selected", "true");
    await expect(humanTab).toHaveAttribute("aria-selected", "false");

    await humanTab.click();
    await expect(humanTab).toHaveAttribute("aria-selected", "true");

    // Lateral / Medial side buttons
    const sideGroup = page.getByRole("group", { name: "Side" });
    await expect(sideGroup).toBeVisible();
    const lateralBtn = sideGroup.getByRole("button", { name: "Lateral" });
    const medialBtn = sideGroup.getByRole("button", { name: "Medial" });
    await expect(lateralBtn).toHaveAttribute("aria-pressed", "true");
    await medialBtn.click();
    await expect(medialBtn).toHaveAttribute("aria-pressed", "true");
    await expect(lateralBtn).toHaveAttribute("aria-pressed", "false");

    // Source filter chips
    const sourceGroup = page.getByRole("group", { name: "Data sources" });
    await expect(sourceGroup).toBeVisible();
    const chips = sourceGroup.locator("button[data-source-chip]");
    const chipCount = await chips.count();
    expect(chipCount).toBeGreaterThanOrEqual(2);
    await expect(chips.first()).toHaveAttribute("aria-pressed", "true");
    await chips.first().click();
    await expect(chips.first()).toHaveAttribute("aria-pressed", "false");
    await chips.first().click();
    await expect(chips.first()).toHaveAttribute("aria-pressed", "true");

    // Selecting a drawn region (or coarse bucket fallback) opens the selection panel.
    // On Medial view, `cingulate` sits inside the arch without bounding-box occlusion;
    // fall back to keyboard Enter on the first `[data-region]` if absent.
    const cingulate = page.locator('svg [data-region="cingulate"]').first();
    const drawnRegion = page.locator("svg [data-region]").first();
    if ((await cingulate.count()) > 0) {
      await cingulate.click();
    } else if ((await drawnRegion.count()) > 0) {
      await drawnRegion.focus();
      await drawnRegion.press("Enter");
    } else {
      await page.locator("[data-bucket] button").first().click();
    }
    const panel = page.locator("[data-panel]");
    await expect(panel).toBeVisible();
    const closeBtn = panel.getByRole("button", { name: "Close panel" });
    await closeBtn.click();
    await expect(panel).toBeHidden();
    await expect(
      page.getByRole("heading", { name: "Pick a region" }),
    ).toBeVisible();
  });

  test("/full-datasets last-page tbody tr count matches Y - X + 1", async ({
    page,
  }) => {
    await page.goto("/full-datasets?select=mutant_behavior_fingerprints");
    const summary = page.getByText(/Showing rows /);
    await expect(summary).toBeVisible();

    const nextBtn = page.getByRole("button", { name: "Next", exact: true });
    await expect(nextBtn).toBeVisible();
    await expect(nextBtn).toBeEnabled();

    const beforeSummary = (await summary.textContent()) ?? "";
    const lastPageBtn = nextBtn.locator(
      "xpath=preceding-sibling::div[1]//button[last()]",
    );
    await lastPageBtn.click();

    await expect(summary).not.toHaveText(beforeSummary);
    await expect(nextBtn).toBeDisabled();

    const text = (await summary.textContent()) ?? "";
    const match = text.match(/Showing rows ([\d,]+)\u2013([\d,]+) of ([\d,]+)/);
    expect(match, `unexpected summary text: ${text}`).not.toBeNull();
    const x = Number(match![1].replace(/,/g, ""));
    const y = Number(match![2].replace(/,/g, ""));
    const z = Number(match![3].replace(/,/g, ""));
    expect(y).toBe(z);

    const expectedRowCount = y - x + 1;
    await expect(page.locator("table tbody tr")).toHaveCount(expectedRowCount);
  });

  test("/dataset-changelog clicking New datasets and Updates tabs updates filtered content", async ({
    page,
  }) => {
    await page.goto("/dataset-changelog");
    const tablist = page.getByRole("tablist", { name: "Changelog view" });
    await expect(tablist).toBeVisible();

    const panel = page.locator("#changelog-tabpanel");
    await expect(panel.locator("table").first()).toBeVisible();

    // Click "New datasets" tab
    const newTab = tablist.getByRole("tab", { name: "New datasets" });
    await newTab.click();
    await expect(newTab).toHaveAttribute("aria-selected", "true");
    await expect(
      page.getByText(/Datasets in the order they were added, newest first/),
    ).toBeVisible();
    await expect(panel.getByRole("columnheader", { name: "Added" })).toBeVisible();
    await expect(panel.getByRole("columnheader", { name: "Paper" })).toBeVisible();
    await expect(panel.getByRole("columnheader", { name: "Tables" })).toBeVisible();

    // Click "Updates" tab
    const updatesTab = tablist.getByRole("tab", { name: "Updates" });
    await updatesTab.click();
    await expect(updatesTab).toHaveAttribute("aria-selected", "true");
    await expect(newTab).toHaveAttribute("aria-selected", "false");
    await expect(
      page.getByText("Changes to datasets after they were first added"),
    ).toBeVisible();
    await expect(panel.getByRole("columnheader", { name: "Date" })).toBeVisible();
    await expect(panel.getByRole("columnheader", { name: "Change" })).toBeVisible();
    // "New" badge is only rendered in "all" view, never in "updates" view
    await expect(panel.getByTitle("Status: new dataset")).toHaveCount(0);
  });
});
