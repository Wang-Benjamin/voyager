import { test, expect, type Page, type BrowserContext } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { randomUUID } from "node:crypto";
import { defaultTripInput, makeDemoTrip } from "../../src/lib/domain/demo";
import { toItinerary } from "../../src/lib/domain/itinerary";
import { type Plan } from "../../src/lib/domain/schema";

const unique = () => `Traveler_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
async function register(context: BrowserContext, username = unique()) {
  const response = await context.request.post("/api/auth", {
    data: { username, email: `${username}@example.test`, password: "Disposable-test-12345" },
  });
  expect(response.ok()).toBeTruthy();
  return (await response.json()).profile as { uid: string; username: string };
}
async function saveFixture(context: BrowserContext) {
  const response = await context.request.post("/api/plans", {
    data: { itinerary: makeDemoTrip(defaultTripInput()), mutationId: randomUUID() },
  });
  expect(response.ok()).toBeTruthy();
  return (await response.json()).plan as Plan;
}
async function sample(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Build my itinerary", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Lisbon, at your pace", exact: true }),
  ).toBeVisible();
}
test("planner validation preserves input and offers a usable sample", async ({ page }) => {
  const external: string[] = [];
  page.on("request", (request) => {
    if (!new URL(request.url()).hostname.match(/^(127\.0\.0\.1|localhost)$/))
      external.push(request.url());
  });
  await page.goto("/");
  await page.getByLabel("Destination", { exact: true }).fill("");
  await page.getByRole("button", { name: "Build my itinerary", exact: true }).click();
  await expect(page.getByText("Enter a destination.", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Budget", { exact: true })).toHaveValue("450");
  await page.getByLabel("Destination", { exact: true }).fill("Unknown sample city");
  await page.getByRole("button", { name: "Build my itinerary", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "local sample supports" })).toBeVisible();
  await page.getByLabel("Destination", { exact: true }).fill("Lisbon, Portugal");
  await page.getByRole("button", { name: "Build my itinerary", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Lisbon, at your pace", exact: true }),
  ).toBeVisible();
  expect(external).toEqual([]);
});
test("manual activities can be added, moved between days, and removed", async ({ page }) => {
  await sample(page);
  await page.getByRole("button", { name: "Add activity", exact: true }).click();
  await page.getByLabel("Activity name", { exact: true }).fill("Sunset by the river");
  await page.getByLabel("Cost (EUR)", { exact: true }).fill("12.50");
  await page.getByRole("button", { name: "Save activity", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Sunset by the river", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Verify location", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Options for Sunset by the river", exact: true }).click();
  await page.getByRole("menuitem", { name: "Edit or move", exact: true }).click();
  await page.getByRole("combobox", { name: "Travel day", exact: true }).click();
  await page.getByRole("option", { name: /Day 2/ }).click();
  await page.getByRole("button", { name: "Save activity", exact: true }).click();
  await expect(page.getByRole("button", { name: "Sunset by the river", exact: true })).toHaveCount(
    0,
  );
  await page.getByRole("button", { name: /Day 2 Sun/ }).click();
  await page.getByRole("button", { name: "Options for Sunset by the river", exact: true }).click();
  await page.getByRole("menuitem", { name: "Remove activity", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Remove activity", exact: true })
    .click();
  await expect(page.getByRole("button", { name: "Sunset by the river", exact: true })).toHaveCount(
    0,
  );
});
test("AI review is scoped, discardable, and preserves unaffected days", async ({ page }) => {
  await sample(page);
  await page
    .getByLabel("What would you like to change?", { exact: true })
    .fill("Make this day more relaxed with less walking");
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("Current");
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect(page.locator(".timeline-item")).toHaveCount(4);
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await page.getByRole("button", { name: "Apply changes", exact: true }).click();
  await expect(page.locator(".timeline-item")).toHaveCount(3);
  await page.getByRole("button", { name: /Day 2 Sun/ }).click();
  await expect(page.locator(".timeline-item")).toHaveCount(4);
  await page.reload();
  await expect(page.locator(".timeline-item")).toHaveCount(3);
});
test("guest registration saves the same draft and renders an initial avatar", async ({ page }) => {
  await sample(page);
  await page.getByRole("button", { name: "Save trip", exact: true }).click();
  await page.getByRole("button", { name: "Create an account", exact: true }).click();
  const username = unique();
  await page.getByLabel("Username", { exact: true }).fill(username);
  await page.getByLabel("Email", { exact: true }).fill(`${username}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill("Disposable-test-12345");
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page).toHaveURL(/\/trips\/trip_/);
  await expect(page.getByLabel(`Account: ${username}`, { exact: true })).toContainText("T");
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "My trips", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Lisbon, at your pace", exact: true }),
  ).toBeVisible();
  await expect(page.locator('input[type="file"]')).toHaveCount(0);
});
test("sharing, live collaboration, guest viewing, and revocation work together", async ({
  browser,
}) => {
  const owner = await browser.newContext({ baseURL: "http://127.0.0.1:3100" });
  const editor = await browser.newContext({ baseURL: "http://127.0.0.1:3100" });
  const guest = await browser.newContext({ baseURL: "http://127.0.0.1:3100" });
  try {
    await register(owner);
    const companion = await register(editor);
    const plan = await saveFixture(owner);
    const ownerPage = await owner.newPage();
    await ownerPage.goto(`/trips/${plan.id}`);
    await ownerPage.getByRole("button", { name: "Share", exact: true }).click();
    await ownerPage.getByLabel("Their username", { exact: true }).fill(companion.username);
    await ownerPage.getByRole("combobox", { name: "Collaborator permission", exact: true }).click();
    await ownerPage.getByRole("option", { name: "Can edit", exact: true }).click();
    await ownerPage.getByRole("button", { name: "Invite editor", exact: true }).click();
    await expect(ownerPage.getByText(companion.username, { exact: true })).toBeVisible();
    await ownerPage.getByRole("button", { name: "Create view-only link", exact: true }).click();
    const link = await ownerPage.getByLabel("View-only sharing link", { exact: true }).inputValue();
    const guestPage = await guest.newPage();
    await guestPage.goto(link);
    await expect(guestPage.getByText("View only", { exact: true })).toBeVisible();
    await expect(guestPage.getByRole("button", { name: "Add activity", exact: true })).toHaveCount(
      0,
    );
    await ownerPage.getByRole("button", { name: "Close dialog", exact: true }).click();
    const editorPage = await editor.newPage();
    await editorPage.goto(`/trips/${plan.id}`);
    await editorPage.getByRole("button", { name: "Rename trip", exact: true }).click();
    await editorPage.getByLabel("Trip name", { exact: true }).fill("A Lisbon trip, together");
    await editorPage.getByRole("button", { name: "Save name", exact: true }).click();
    await expect(
      ownerPage.getByRole("heading", { name: "A Lisbon trip, together", exact: true }),
    ).toBeVisible();
    await ownerPage.getByRole("button", { name: "Share", exact: true }).click();
    await ownerPage.getByRole("button", { name: "Revoke all links", exact: true }).click();
    await ownerPage
      .getByRole("dialog")
      .filter({ hasText: "Revoke all view-only links?" })
      .getByRole("button", { name: "Revoke access", exact: true })
      .click();
    await guestPage.reload();
    await expect(guestPage.getByRole("alert").filter({ hasText: "revoked" })).toBeVisible();
    await ownerPage
      .getByRole("button", { name: `Remove access for ${companion.username}`, exact: true })
      .click();
    await ownerPage
      .getByRole("dialog")
      .filter({ hasText: `Remove ${companion.username}` })
      .getByRole("button", { name: "Revoke access", exact: true })
      .click();
    expect((await editor.request.get(`/api/plans/${plan.id}`)).status()).toBe(404);
  } finally {
    await Promise.all([owner.close(), editor.close(), guest.close()]);
  }
});
test("a lost save response can be retried without duplicating the edit", async ({
  page,
  context,
}) => {
  await register(context);
  const plan = await saveFixture(context);
  await page.goto(`/trips/${plan.id}`);
  let dropped = false;
  await page.route(`**/api/plans/${plan.id}`, async (route) => {
    if (route.request().method() === "PATCH" && !dropped) {
      dropped = true;
      await route.fetch();
      await route.abort("failed");
    } else await route.continue();
  });
  await page.getByRole("button", { name: "Rename trip", exact: true }).click();
  await page.getByLabel("Trip name", { exact: true }).fill("Recovered save");
  await page.getByRole("button", { name: "Save name", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Couldn't reach Voyager");
  await page.getByRole("button", { name: "Close dialog", exact: true }).click();
  await page.getByRole("button", { name: "Retry saving", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  const current = (await (await context.request.get(`/api/plans/${plan.id}`)).json()).plan;
  expect(current.revision).toBe(plan.revision + 1);
  expect(current.title).toBe("Recovered save");
});
test("concurrent changes show recovery instead of silently overwriting", async ({
  page,
  context,
}) => {
  await register(context);
  const plan = await saveFixture(context);
  await page.goto(`/trips/${plan.id}`);
  await page.getByRole("button", { name: "Rename trip", exact: true }).click();
  const response = await context.request.patch(`/api/plans/${plan.id}`, {
    data: {
      itinerary: { ...toItinerary(plan), title: "Changed on another device" },
      expectedRevision: plan.revision,
      mutationId: randomUUID(),
    },
  });
  expect(response.ok()).toBeTruthy();
  await page.getByLabel("Trip name", { exact: true }).fill("My stale edit");
  await page.getByRole("button", { name: "Save name", exact: true }).click();
  await page.getByRole("button", { name: "Close dialog", exact: true }).click();
  await page.getByRole("button", { name: "Review versions", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("Changed on another device");
  await page.getByRole("button", { name: "Use latest version", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Changed on another device", exact: true }),
  ).toBeVisible();
});
test("desktop and phone layouts remain accessible without overflow", async ({ page }) => {
  await page.goto("/");
  const plannerAudit = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  expect(plannerAudit.violations).toEqual([]);
  await page.getByRole("button", { name: "Build my itinerary", exact: true }).click();
  await expect(page.locator(".timeline-item")).toHaveCount(4);
  await page.setViewportSize({ width: 1536, height: 1024 });
  await page.screenshot({ path: "/tmp/voyager-desktop.png", fullPage: true });
  const tripAudit = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  expect(tripAudit.violations).toEqual([]);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.screenshot({ path: "/tmp/voyager-mobile.png", fullPage: true });
  const phoneAudit = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  expect(phoneAudit.violations).toEqual([]);
});
test("keyboard controls and dialog focus restore correctly", async ({ page }) => {
  await sample(page);
  const activity = page.getByRole("button", { name: "Pastéis de Belém", exact: true });
  await activity.click();
  await expect(page.getByRole("dialog")).toContainText("Place details");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(activity).toBeFocused();
  const mode = page.getByRole("combobox", { name: "Map travel mode", exact: true });
  await mode.focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("option", { name: "Walk", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("option", { name: "Transit", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(mode).toContainText("Transit");
  await expect(mode).toBeFocused();
});
test("reordering previews a schedule before applying it", async ({ page }) => {
  await sample(page);
  await page.getByRole("button", { name: "Options for Pastéis de Belém", exact: true }).click();
  await page.getByRole("menuitem", { name: "Move down", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("Review the new order");
  await page.getByRole("button", { name: "Apply changes", exact: true }).click();
  await expect(page.locator(".timeline-item .activity-name").first()).toHaveText(
    "Jerónimos Monastery",
  );
  await expect(page.locator(".timeline-item .activity-time").first()).toHaveText("09:00");
});
test("account changes update the initial avatar and verify the current password", async ({
  page,
  context,
}) => {
  await register(context);
  await page.goto("/account");
  const username = `amber_${randomUUID().slice(0, 8)}`;
  await page.getByLabel("Username", { exact: true }).fill(username);
  await page.getByRole("button", { name: "Save username", exact: true }).click();
  await expect(page.getByLabel(`Account: ${username}`, { exact: true })).toContainText("A");
  await expect(page.locator('input[type="file"]')).toHaveCount(0);
  await page.getByLabel("Current password", { exact: true }).fill("wrong-password");
  await page.getByLabel("New password", { exact: true }).fill("Updated-disposable-12345");
  await page.getByRole("button", { name: "Change password", exact: true }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "current password doesn't match" }),
  ).toBeVisible();
  await page.getByLabel("Current password", { exact: true }).fill("Disposable-test-12345");
  await page.getByRole("button", { name: "Change password", exact: true }).click();
  await expect(page.getByText("Password changed.", { exact: true })).toBeVisible();
});
