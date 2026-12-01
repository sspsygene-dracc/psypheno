import { test, expect } from "@playwright/test";

test.describe("M3 UX, accessibility, and responsive checks", () => {
  test("branded /404 page renders Header, Footer, and home link", async ({
    page,
  }) => {
    const response = await page.goto("/no-such-route-m3-check");
    expect(response?.status()).toBe(404);
    await expect(page.locator("header")).toBeVisible();
    await expect(page.locator("footer")).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Page not found" }),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Go to home page" }),
    ).toHaveAttribute("href", "/");
  });

  test("Header desktop Other dropdown supports ArrowDown, ArrowUp, and Escape focus return", async ({
    page,
  }) => {
    await page.goto("/");
    const otherBtn = page.getByRole("button", { name: /^Other/ });
    await expect(otherBtn).toBeVisible();
    await otherBtn.focus();

    await otherBtn.press("ArrowDown");
    const menu = page.locator("#header-other-menu");
    await expect(menu).toBeVisible();
    await expect(otherBtn).toHaveAttribute("aria-expanded", "true");
    await expect(otherBtn).toHaveAttribute("aria-controls", "header-other-menu");

    const items = menu.getByRole("menuitem");
    await expect(items.nth(0)).toBeFocused();

    await page.keyboard.press("ArrowDown");
    await expect(items.nth(1)).toBeFocused();

    await page.keyboard.press("ArrowUp");
    await expect(items.nth(0)).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(otherBtn).toHaveAttribute("aria-expanded", "false");
    await expect(otherBtn).toBeFocused();
  });

  test("/full-datasets combobox ARIA attributes and last-page row range", async ({
    page,
  }) => {
    await page.goto("/full-datasets");
    const picker = page.getByLabel("Find a dataset");
    await expect(picker).toHaveAttribute("role", "combobox");
    await expect(picker).toHaveAttribute("aria-autocomplete", "list");
    await expect(picker).toHaveAttribute("aria-expanded", "false");

    await picker.click();
    await expect(picker).toHaveAttribute("aria-expanded", "true");
    await expect(picker).toHaveAttribute(
      "aria-controls",
      "dataset-picker-listbox",
    );
    await expect(picker).toHaveAttribute("aria-activedescendant", /^dataset-opt-/);
    await expect(page.locator("#dataset-picker-listbox")).toBeVisible();

    // Load a paginated dataset and jump to its last page
    await page.goto("/full-datasets?select=mutant_behavior_fingerprints");
    const summary = page.getByText(/Showing (rows|all)/);
    await expect(summary).toBeVisible();

    const nextBtn = page.getByRole("button", { name: "Next", exact: true });
    if (await nextBtn.isVisible()) {
      const beforeSummary = (await summary.textContent()) ?? "";
      // renderPageNumbers() wraps page buttons in a <div> immediately before Next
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
      expect(x).toBeLessThanOrEqual(y);
      expect(y).toBe(z);
    }
  });

  test("/matrix supports cell click popover, close button, keyboard traversal, Enter, and Escape", async ({
    page,
  }) => {
    await page.goto("/matrix");
    const canvas = page.locator('canvas[aria-label^="Cross-modality heatmap"]');
    await expect(canvas).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(async () => {
        const lbl = await canvas.getAttribute("aria-label");
        const m = lbl?.match(/by (\d+) measurement columns/);
        return m ? Number(m[1]) : 0;
      }, { timeout: 30_000 })
      .toBeGreaterThan(0);

    // Click inside canvas to open popover
    await canvas.click({ position: { x: 8, y: 8 } });
    const dialog = page.getByRole("dialog", { name: "Cell value" });
    await expect(dialog).toBeVisible();

    const closeBtn = page.getByRole("button", { name: "Close cell details" });
    await expect(closeBtn).toBeVisible();
    await closeBtn.click();
    await expect(dialog).toBeHidden();

    // Keyboard arrow traversal + Enter -> Escape returns focus to canvas
    await canvas.focus();
    await canvas.press("ArrowRight");
    await canvas.press("ArrowDown");
    await canvas.press("Enter");
    await expect(dialog).toBeVisible();
    await expect(closeBtn).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(canvas).toBeFocused();
  });

  test("/dataset-changelog tablist supports Left/Right arrow navigation", async ({
    page,
  }) => {
    await page.goto("/dataset-changelog");
    const tablist = page.getByRole("tablist", { name: "Changelog view" });
    await expect(tablist).toBeVisible();
    const tabs = tablist.getByRole("tab");
    const count = await tabs.count();
    expect(count).toBeGreaterThanOrEqual(2);

    await tabs.nth(0).focus();
    await expect(tabs.nth(0)).toBeFocused();
    await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
    const panelId = await tabs.nth(0).getAttribute("aria-controls");
    expect(panelId).toBe("changelog-tabpanel");
    // Wait for client hydration + data fetch before keyboard interaction
    await expect(page.locator(`#${panelId} table`).first()).toBeVisible();

    await tabs.nth(0).press("ArrowRight");
    await expect(tabs.nth(1)).toBeFocused();
    await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
    await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "false");

    await tabs.nth(1).press("ArrowLeft");
    await expect(tabs.nth(0)).toBeFocused();
    await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
  });

  test("mobile viewport (375x812): .home-news visible on / and .pubs-facets unclipped on /publications", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });

    await page.goto("/");
    const news = page.locator(".home-news");
    await expect(news).toBeVisible();

    await page.goto("/publications");
    await expect(
      page.getByRole("heading", { name: "Publications & Datasets" }),
    ).toBeVisible();
    const facets = page.locator(".pubs-facets");
    await expect(facets).toBeVisible();
    const styles = await facets.evaluate((el) => {
      const cs = window.getComputedStyle(el);
      return {
        maxHeight: cs.maxHeight,
        overflowY: cs.overflowY,
        position: cs.position,
      };
    });
    expect(styles.maxHeight).toBe("none");
    expect(styles.overflowY).toBe("visible");
    expect(styles.position).toBe("static");

    const docScrollable = await page.evaluate(
      () => document.documentElement.scrollHeight > window.innerHeight,
    );
    expect(docScrollable).toBe(true);
  });
});
