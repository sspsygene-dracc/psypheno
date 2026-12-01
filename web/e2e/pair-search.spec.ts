import { test, expect } from "@playwright/test";
import { selectGeneInBox, waitForResults } from "./helpers";

// Flow 2: Home → pair-mode search → perturbed/target results render.
test("home: perturbed + target pair narrows the result set", async ({ page }) => {
  await page.goto("/");
  await selectGeneInBox(page, "Perturbed gene", "FOXG1");
  await selectGeneInBox(page, "Target gene", "BDNF");
  const heading = await waitForResults(page);
  // Heading should reflect both selections.
  await expect(heading).toContainText("FOXG1");
  await expect(heading).toContainText("BDNF");
  // The two side panels label the perturbed and target genes
  // respectively in separate flex spans (`Perturbed` / `Target` pill +
  // `gene: SYMBOL`).
  const perturbedGeneLabel = page.getByText("gene: FOXG1", { exact: true }).first();
  await expect(perturbedGeneLabel).toBeVisible();
  await expect(
    perturbedGeneLabel.locator("..").getByText("Perturbed", { exact: true }),
  ).toBeVisible();

  const targetGeneLabel = page.getByText("gene: BDNF", { exact: true }).first();
  await expect(targetGeneLabel).toBeVisible();
  await expect(
    targetGeneLabel.locator("..").getByText("Target", { exact: true }),
  ).toBeVisible();
});
