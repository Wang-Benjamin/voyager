export const defaultPlanningModel = "openrouter/free";
export const defaultRoutingModels = Object.freeze([defaultPlanningModel]);
export const reasoningPreferences = Object.freeze({ exclude: true });
export function isFreeModel(model: string) {
  return (
    model.length <= 120 &&
    (model === "openrouter/free" || /^[a-z\d_.-]+\/[a-z\d_.-]+:free$/i.test(model))
  );
}
export function routingModels(primary: string, configuredFallbacks?: string) {
  const fallbacks =
    configuredFallbacks === undefined
      ? defaultRoutingModels.filter((model) => model !== primary)
      : configuredFallbacks
          .split(",")
          .map((model) => model.trim())
          .filter(Boolean);
  const models = [...new Set([primary, ...fallbacks])];
  if (models.length > 3 || models.some((model) => !isFreeModel(model)))
    throw new Error("Configure up to three free model identifiers.");
  return models;
}
export function rateLimitRetries(value?: string) {
  if (value === undefined || !value.trim()) return 2;
  const retries = Number(value);
  return Number.isInteger(retries) && retries >= 0 ? Math.min(retries, 2) : 2;
}
export function freeModelProviderPreferences(env: Record<string, string | undefined> = {}) {
  const value = env.OPENROUTER_REQUIRE_ZDR?.trim().toLowerCase() || "false";
  if (value !== "true" && value !== "false")
    throw new Error("Set OPENROUTER_REQUIRE_ZDR to true or false.");
  return {
    allow_fallbacks: true,
    require_parameters: true,
    data_collection: "deny",
    zdr: value === "true",
    max_price: { prompt: 0, completion: 0 },
    sort: "throughput",
  };
}
