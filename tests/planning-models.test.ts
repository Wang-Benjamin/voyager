import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { selectPlanningModels } from "@/lib/server/openrouter-config";
import { providerJson } from "@/lib/server/http";

vi.mock("@/lib/server/http", () => ({ providerJson: vi.fn() }));
const model = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  pricing: { prompt: "0", completion: "0" },
  supported_parameters: ["structured_outputs", "response_format", "max_tokens", "temperature"],
  top_provider: { max_completion_tokens: 8192 },
  ...overrides,
});
const optional = model("test/optional:free", {
  supported_parameters: ["structured_outputs", "response_format", "max_tokens", "reasoning"],
  reasoning: { mandatory: false, default_enabled: true },
});

describe("capability-aware free model selection", () => {
  it("excludes mandatory and unknown reasoning, paid or insufficient endpoints, and dynamic routers", () => {
    const data = [
      optional,
      model("test/plain:free"),
      model("test/mandatory:free", { reasoning: { mandatory: true } }),
      model("test/unknown:free", { supported_parameters: optional.supported_parameters }),
      model("test/paid:free", { pricing: { prompt: "0", completion: "0.001" } }),
      model("test/limited:free", { top_provider: { max_completion_tokens: 1024 } }),
      model("openrouter/free"),
      model("test/no-schema:free", { supported_parameters: ["response_format", "max_tokens"] }),
    ];
    const selected = selectPlanningModels({ data }, ["openrouter/free"]);
    expect(selected.map((value) => value.id)).toEqual(["test/plain:free", "test/optional:free"]);
    expect(selected[0]).not.toHaveProperty("reasoning");
    expect(selected[1].reasoning).toEqual({ enabled: false, exclude: true });
    expect(selected[1]).not.toHaveProperty("temperature");
    expect(selectPlanningModels({ data }, ["test/mandatory:free"])).toEqual([]);
  });
  it("respects ordered explicit models, deduplicates and respects completion limits", () => {
    const data = [
      model("test/a:free", { top_provider: { max_completion_tokens: 4096 } }),
      model("test/b:free"),
    ];
    expect(
      selectPlanningModels({ data }, ["test/b:free", "test/a:free", "openrouter/free"]).map(
        (value) => value.id,
      ),
    ).toEqual(["test/b:free", "test/a:free"]);
    expect(selectPlanningModels({ data }, ["test/a:free"])[0].maxTokens).toBe(4096);
    expect(() => selectPlanningModels({}, ["openrouter/free"])).toThrow();
  });
});

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.mocked(providerJson).mockReset();
  vi.stubEnv("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
describe("catalog caching and cooldowns", () => {
  it("coalesces concurrent catalog reads and caches public capabilities for five minutes", async () => {
    const { planningModels } = await import("@/lib/server/planning-models");
    vi.mocked(providerJson).mockResolvedValue({ data: [optional] });
    const results = await Promise.all(
      Array.from({ length: 5 }, () => planningModels(["openrouter/free"])),
    );
    expect(results.every((value) => value[0].id === optional.id)).toBe(true);
    expect(providerJson).toHaveBeenCalledOnce();
    expect(providerJson).toHaveBeenCalledWith("https://openrouter.ai/api/v1/models", {}, 4000);
    await planningModels(["openrouter/free"]);
    expect(providerJson).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(300001);
    await planningModels(["openrouter/free"]);
    expect(providerJson).toHaveBeenCalledTimes(2);
  });
  it("does not cache failed reads, skips cooling models, and reconsiders them after a minute", async () => {
    const { planningModels, coolDownModel } = await import("@/lib/server/planning-models");
    vi.mocked(providerJson)
      .mockRejectedValueOnce(new Error("Unavailable"))
      .mockResolvedValue({ data: [optional] });
    await expect(planningModels(["openrouter/free"])).rejects.toHaveProperty(
      "code",
      "AI_MODELS_UNAVAILABLE",
    );
    expect(await planningModels(["openrouter/free"])).toHaveLength(1);
    coolDownModel(optional.id);
    await expect(planningModels(["openrouter/free"])).rejects.toHaveProperty(
      "code",
      "AI_MODELS_UNAVAILABLE",
    );
    await vi.advanceTimersByTimeAsync(60001);
    expect(await planningModels(["openrouter/free"])).toHaveLength(1);
  });
  it("rejects unofficial API destinations before fetching", async () => {
    const { planningModels } = await import("@/lib/server/planning-models");
    vi.stubEnv("OPENROUTER_BASE_URL", "https://untrusted.example/api/v1");
    await expect(planningModels(["openrouter/free"])).rejects.toHaveProperty(
      "code",
      "PROVIDER_SETUP",
    );
    expect(providerJson).not.toHaveBeenCalled();
  });
});
