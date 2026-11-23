import { describe, expect, it } from "vitest";
import {
  defaultPlanningModel,
  routingModels,
  rateLimitRetries,
  freeModelProviderPreferences,
  reasoningPreferences,
} from "@/lib/server/openrouter-config";

const fallback = "test-provider/test-model:free";
describe("free model routing configuration", () => {
  it("hides reasoning content without disabling or forcing an unsupported effort level", () => {
    expect(reasoningPreferences).toEqual({ exclude: true });
    expect(reasoningPreferences).not.toHaveProperty("enabled");
    expect(reasoningPreferences).not.toHaveProperty("effort");
    expect(reasoningPreferences).not.toHaveProperty("max_tokens");
  });
  it("defaults to automatic free routing and preserves explicit model ordering", () => {
    expect(defaultPlanningModel).toBe("openrouter/free");
    expect(routingModels(defaultPlanningModel)).toEqual([defaultPlanningModel]);
    expect(routingModels(fallback)).toEqual([fallback, defaultPlanningModel]);
    expect(routingModels("openrouter/free")).toEqual(["openrouter/free"]);
    expect(
      routingModels(defaultPlanningModel, ` ${fallback}, ${defaultPlanningModel},${fallback}`),
    ).toEqual([defaultPlanningModel, fallback]);
    expect(routingModels(defaultPlanningModel, "")).toEqual([defaultPlanningModel]);
  });
  it("leaves specific fallback models as explicit operator choices", () => {
    expect(routingModels(defaultPlanningModel)).not.toContain("particle-ai/particle-1:free");
    expect(routingModels(defaultPlanningModel, "other/explicit-override:free")).toEqual([
      defaultPlanningModel,
      "other/explicit-override:free",
    ]);
  });
  it.each([undefined, "", "false", " FALSE "])(
    "makes request-level ZDR optional (%s) while allowing collection and excluding paid endpoints",
    (value) => {
      expect(freeModelProviderPreferences({ OPENROUTER_REQUIRE_ZDR: value })).toEqual({
        allow_fallbacks: true,
        require_parameters: true,
        data_collection: "allow",
        zdr: false,
        max_price: { prompt: 0, completion: 0 },
        sort: "latency",
      });
    },
  );
  it("supports explicitly requiring ZDR without changing model selection", () => {
    expect(freeModelProviderPreferences({ OPENROUTER_REQUIRE_ZDR: " TRUE " })).toHaveProperty(
      "zdr",
      true,
    );
    expect(freeModelProviderPreferences()).toHaveProperty("zdr", false);
    expect(defaultPlanningModel).toBe("openrouter/free");
  });
  it.each(["0", "1", "off", "invalid"])("rejects invalid ZDR configuration (%s)", (value) => {
    expect(() => freeModelProviderPreferences({ OPENROUTER_REQUIRE_ZDR: value })).toThrow(
      "true or false",
    );
  });
  it.each([
    "paid/model",
    "author/model:free?plugin=web",
    "http://author/model:free",
    "author/model:free,other/model:free,third/model:free",
  ])("rejects unsafe or oversized fallback configuration: %s", (fallbacks) => {
    expect(() => routingModels(defaultPlanningModel, fallbacks)).toThrow();
  });
  it("bounds operator retry settings to at most two", () => {
    expect(rateLimitRetries()).toBe(2);
    expect(rateLimitRetries("")).toBe(2);
    expect(rateLimitRetries("0")).toBe(0);
    expect(rateLimitRetries("1")).toBe(1);
    expect(rateLimitRetries("99")).toBe(2);
    for (const value of ["-1", "NaN", "0.5"]) expect(rateLimitRetries(value)).toBe(2);
  });
});

it("supports explicit collection denial and rejects invalid collection settings", () => {
  expect(freeModelProviderPreferences({ OPENROUTER_DATA_COLLECTION: "deny" }).data_collection).toBe(
    "deny",
  );
  expect(
    freeModelProviderPreferences({ OPENROUTER_DATA_COLLECTION: " ALLOW " }).data_collection,
  ).toBe("allow");
  expect(() => freeModelProviderPreferences({ OPENROUTER_DATA_COLLECTION: "true" })).toThrow(
    "allow or deny",
  );
});
