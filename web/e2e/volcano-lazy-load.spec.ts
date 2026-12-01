import { test, expect } from "@playwright/test";

// Coverage for the lazy-loaded volcano chart:
// EffectDistributionChart ships in its own dynamic chunk AND starts collapsed
// by default so neither the home page nor initial gene results trigger
// /api/effect-distribution until the user expands a volcano plot.
//
// 1. Loading the home page with no gene selected does NOT request
//    /api/effect-distribution.
// 2. Loading /?target=FOXG1 renders collapsed Volcano plot (...) buttons with
//    aria-expanded="false" and fires ZERO /api/effect-distribution requests
//    until a button is clicked.
// 3. Clicking the button expands it (aria-expanded="true"), triggers
//    /api/effect-distribution, and renders an SVG.

test("volcano: not requested on bare home page", async ({ page }) => {
  const distRequests: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("/api/effect-distribution")) {
      distRequests.push(req.url());
    }
  });
  await page.goto("/");
  await expect(page.getByPlaceholder("Target gene")).toBeVisible();
  await page.waitForTimeout(500);
  expect(
    distRequests,
    "no gene selected — the volcano chunk shouldn't request its data",
  ).toEqual([]);
});

test("volcano: stays collapsed with zero requests until clicked, then mounts and renders SVG", async ({
  page,
}) => {
  const distRequests: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("/api/effect-distribution")) {
      distRequests.push(req.url());
    }
  });

  await page.goto("/?target=FOXG1");
  const heading = page.getByRole("heading", { name: /^Results for/ });
  await expect(heading).toBeVisible();

  const volcanoBtn = page
    .getByRole("button", { name: /^Volcano plot \(/ })
    .first();
  await expect(volcanoBtn).toBeVisible({ timeout: 15_000 });
  await expect(volcanoBtn).toHaveAttribute("aria-expanded", "false");

  // Give the page time to settle; collapsed-by-default means zero requests.
  await page.waitForTimeout(400);
  expect(
    distRequests,
    "collapsed volcano plots must not request /api/effect-distribution before click",
  ).toEqual([]);

  // Expanding the volcano plot triggers the lazy chunk + API fetch + SVG render.
  await volcanoBtn.click();
  await expect(volcanoBtn).toHaveAttribute("aria-expanded", "true");

  await expect
    .poll(() => distRequests.length, { timeout: 10_000 })
    .toBeGreaterThanOrEqual(1);

  const svg = page
    .locator(".recharts-wrapper svg, svg.recharts-surface")
    .first();
  await expect(svg).toBeVisible({ timeout: 15_000 });
});
