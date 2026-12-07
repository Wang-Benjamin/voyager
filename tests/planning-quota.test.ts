import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileRepository, repository } from "@/lib/server/repository";
import { consumePlanningQuota } from "@/lib/server/quotas";

vi.mock("@/lib/server/repository", async (original) => ({
  ...(await original<typeof import("@/lib/server/repository")>()),
  repository: vi.fn(),
}));
let directory: string;
let store: FileRepository;
const dayKey = () => `llm_${new Date().toISOString().slice(0, 10)}`;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "voyager-quota-"));
  store = new FileRepository(directory);
  vi.mocked(repository).mockReturnValue(store);
  vi.stubEnv("LLM_DAILY_LIMIT", "10");
  vi.stubEnv("LLM_MINUTE_LIMIT", "3");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});
describe("atomic planning quotas", () => {
  it.each([
    { label: "default", value: undefined },
    { label: "configured", value: "80" },
    { label: "capped", value: "800" },
  ])(
    "permits the 80th daily request and rejects the 81st with $label limits",
    async ({ value }) => {
      vi.stubEnv("LLM_DAILY_LIMIT", value);
      await store.transaction(async (tx) => {
        tx.set("usage", dayKey(), { count: 79 });
      });
      await consumePlanningQuota();
      await expect(consumePlanningQuota()).rejects.toHaveProperty("code", "QUOTA_REACHED");
      expect(await store.get("usage", dayKey())).toMatchObject({ count: 80 });
      expect((await store.get<{ starts: number[] }>("usage", "llm_rate"))?.starts).toHaveLength(1);
    },
  );
  it.each([
    { label: "default", value: undefined },
    { label: "configured", value: "25" },
    { label: "capped", value: "250" },
  ])(
    "permits the 25th rolling-minute request and rejects the 26th with $label limits",
    async ({ value }) => {
      vi.stubEnv("LLM_MINUTE_LIMIT", value);
      const now = Date.now();
      await store.transaction(async (tx) => {
        tx.set("usage", "llm_rate", { starts: Array.from({ length: 24 }, () => now - 1000) });
      });
      await consumePlanningQuota();
      await expect(consumePlanningQuota()).rejects.toHaveProperty("code", "QUOTA_REACHED");
      expect(await store.get("usage", dayKey())).toMatchObject({ count: 1 });
      expect((await store.get<{ starts: number[] }>("usage", "llm_rate"))?.starts).toHaveLength(25);
    },
  );
  it("limits concurrent reservations and charges daily and rolling allowances exactly once", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => consumePlanningQuota()),
    );
    expect(results.filter((value) => value.status === "fulfilled")).toHaveLength(3);
    expect(results.filter((value) => value.status === "rejected")).toHaveLength(5);
    expect(await store.get("usage", dayKey())).toMatchObject({ count: 3 });
    expect((await store.get<{ starts: number[] }>("usage", "llm_rate"))?.starts).toHaveLength(3);
  });
  it("uses a rolling minute instead of resetting capacity at calendar-minute boundaries", async () => {
    const now = Date.now();
    await store.transaction(async (tx) => {
      tx.set("usage", "llm_rate", { starts: [now - 59000, now - 61000] });
    });
    vi.stubEnv("LLM_MINUTE_LIMIT", "2");
    await consumePlanningQuota();
    await expect(consumePlanningQuota()).rejects.toHaveProperty("code", "QUOTA_REACHED");
    expect(await store.get("usage", dayKey())).toMatchObject({ count: 1 });
  });
  it("does not reserve rolling capacity if the daily allowance is exhausted", async () => {
    await store.transaction(async (tx) => {
      tx.set("usage", dayKey(), { count: 10 });
    });
    await expect(consumePlanningQuota()).rejects.toHaveProperty("code", "QUOTA_REACHED");
    expect(await store.get("usage", "llm_rate")).toBeNull();
    expect(await store.get("usage", dayKey())).toMatchObject({ count: 10 });
  });
});
