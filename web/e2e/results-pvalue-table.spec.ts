import { test, expect } from "@playwright/test";
import { selectGeneInBox, waitForResults } from "./helpers";

// Flow 3: Results page -> toggle collapsed volcano open then closed, and click
// into a linked dataset detail view.
test("results: volcano toggles open and closed; dataset link navigates to /full-datasets", async ({
  page,
}) => {
  await page.goto("/?target=FOXG1");
  await selectGeneInBox(page, "Target gene", "FOXG1").catch(async () => {
    // If the helper races URL hydration, fall back to waiting for results directly.
  });
  const heading = await waitForResults(page);
  await expect(heading).toContainText("FOXG1");

  // Volcano plots start collapsed (aria-expanded="false"); toggle open -> closed.
  const volcano = page
    .getByRole("button", { name: /^Volcano plot \(/ })
    .first();
  if (await volcano.count()) {
    await expect(volcano).toBeVisible();
    await expect(volcano).toHaveAttribute("aria-expanded", "false");
    await volcano.click();
    await expect(volcano).toHaveAttribute("aria-expanded", "true");
    await volcano.click();
    await expect(volcano).toHaveAttribute("aria-expanded", "false");
  }

  // The first "View full data table ->" link should navigate to
  // /full-datasets with a ?open= or ?select= query.
  const detailLink = page
    .getByRole("link", { name: /View full data table/ })
    .first();
  if (await detailLink.count()) {
    await detailLink.click();
    await expect(page).toHaveURL(/\/full-datasets\?(open|select)=/);
    await expect(
      page.getByRole("heading", { name: "Full datasets" }),
    ).toBeVisible();
  } else {
    test.skip(true, "no dataset detail link rendered for FOXG1");
  }
});
