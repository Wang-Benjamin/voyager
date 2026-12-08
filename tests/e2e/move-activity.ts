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
  await page.keyboard.press(direction);
  const announcements = page.getByRole("status").filter({ hasText: /^Draggable item / });
  // The row can move before the drag sensor has registered the new drop target.
  await expect
    .poll(
      async () => {
        const [announcement] = await announcements.allTextContents();
        const match = announcement?.match(
          /^Draggable item (\S+) was moved over droppable area (\S+)\.$/,
        );
        return Boolean(match && match[1] !== match[2]);
      },
      { message: "The keyboard drag should reach another activity before dropping" },
    )
    .toBe(true);
  await page.keyboard.press("Space");
  await expect(item).not.toHaveClass(/dragging/);
}
