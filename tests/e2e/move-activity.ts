import { expect, type Page } from "@playwright/test";

export async function moveActivity(page: Page, name: string, direction: "ArrowUp" | "ArrowDown") {
  const handle = page.getByRole("button", {
    name: `Drag ${name}`,
    exact: true,
    includeHidden: true,
  });
  const item = handle.locator("xpath=ancestor::li[1]");
  await handle.focus();
  await page.keyboard.press("Space");
  await expect(item).toHaveClass(/dragging/);
  // The keyboard sensor attaches its key listener asynchronously after pickup.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  const initialTransform = await item.evaluate((element) => getComputedStyle(element).transform);
  await page.keyboard.press(direction);
  await expect
    .poll(() => item.evaluate((element) => getComputedStyle(element).transform))
    .not.toBe(initialTransform);
  await page.keyboard.press("Space");
  await expect(item).not.toHaveClass(/dragging/);
}
