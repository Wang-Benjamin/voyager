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
