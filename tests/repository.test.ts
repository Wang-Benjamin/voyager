import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileRepository } from "@/lib/server/repository";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});
describe("local transactional storage", () => {
  it("serializes independent concurrent clients without losing writes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "voyager-store-"));
    directories.push(directory);
    const first = new FileRepository(directory);
    const second = new FileRepository(directory);
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        (index % 2 ? first : second).transaction(async (tx) => {
          const value = await tx.get<{ value: number }>("counter", "one");
          await new Promise((resolve) => setTimeout(resolve, 3));
          tx.set("counter", "one", { value: (value?.value ?? 0) + 1 });
        }),
      ),
    );
    expect(await first.get("counter", "one")).toEqual({ value: 12 });
  });
  it("does not persist failed transactions", async () => {
    const directory = await mkdtemp(join(tmpdir(), "voyager-store-"));
    directories.push(directory);
    const store = new FileRepository(directory);
    await expect(
      store.transaction(async (tx) => {
        tx.set("plans", "one", { title: "bad" });
        throw new Error("reject");
      }),
    ).rejects.toThrow("reject");
    expect(await store.get("plans", "one")).toBeNull();
  });
  it("applies the recent-trip limit after sorting", async () => {
    const directory = await mkdtemp(join(tmpdir(), "voyager-store-"));
    directories.push(directory);
    const store = new FileRepository(directory);
    await store.transaction(async (tx) => {
      tx.set("plans", "old", { memberIds: ["one"], updatedAt: "2026-01-01" });
      tx.set("plans", "new", { memberIds: ["one"], updatedAt: "2026-11-01" });
    });
    expect(await store.list("plans", "memberIds", "one", 1)).toEqual([
      { memberIds: ["one"], updatedAt: "2026-11-01" },
    ]);
  });
});
