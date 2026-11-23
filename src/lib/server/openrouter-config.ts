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
  const collection = env.OPENROUTER_DATA_COLLECTION?.trim().toLowerCase() || "allow";
  if (collection !== "allow" && collection !== "deny")
    throw new Error("Set OPENROUTER_DATA_COLLECTION to allow or deny.");
  return {
    allow_fallbacks: true,
    require_parameters: true,
    data_collection: collection,
    zdr: value === "true",
    max_price: { prompt: 0, completion: 0 },
    sort: "latency",
  };
}

export type PlanningModel = {
  id: string;
  maxTokens: number;
  reasoning?: { exclude: true; enabled: false };
  temperature?: number;
};
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export function selectPlanningModels(catalog: unknown, requested: string[]): PlanningModel[] {
  const data = record(catalog).data;
  if (!Array.isArray(data)) throw new Error("Invalid model catalog");
  const eligible: PlanningModel[] = [];
  for (const entry of data) {
    const model = record(entry);
    const price = record(model.pricing);
    const parameters = Array.isArray(model.supported_parameters) ? model.supported_parameters : [];
    const reasoning = record(model.reasoning);
    const maxTokens = record(model.top_provider).max_completion_tokens;
    const zero = (value: unknown) =>
      typeof value === "string" && value.trim() !== "" && Number(value) === 0;
    if (
      typeof model.id !== "string" ||
      !model.id.endsWith(":free") ||
      !isFreeModel(model.id) ||
      !zero(price.prompt) ||
      !zero(price.completion) ||
      !parameters.includes("structured_outputs") ||
      !parameters.includes("response_format") ||
      !parameters.includes("max_tokens") ||
      reasoning.mandatory === true ||
      (reasoning.default_enabled === true && !parameters.includes("reasoning")) ||
      (parameters.includes("reasoning") && reasoning.mandatory !== false) ||
      typeof maxTokens !== "number" ||
      !Number.isSafeInteger(maxTokens) ||
      maxTokens < 2048
    )
      continue;
    eligible.push({
      id: model.id,
      maxTokens: Math.min(8192, maxTokens),
      ...(parameters.includes("temperature") ? { temperature: 0.3 } : {}),
      ...(parameters.includes("reasoning")
        ? { reasoning: { exclude: true, enabled: false } as const }
        : {}),
    });
  }
  eligible.sort(
    (a, b) =>
      Number(Boolean(a.reasoning)) - Number(Boolean(b.reasoning)) || a.id.localeCompare(b.id),
  );
  const selected: PlanningModel[] = [];
  const explicit = new Set(requested.filter((id) => id !== defaultPlanningModel));
  for (const id of requested) {
    const model =
      id === defaultPlanningModel
        ? eligible.find((candidate) => !explicit.has(candidate.id))
        : eligible.find((candidate) => candidate.id === id);
    if (model) selected.push(model);
  }
  if (requested.includes(defaultPlanningModel)) selected.push(...eligible);
  return [...new Map(selected.map((model) => [model.id, model])).values()];
}

export function openrouterBase(value?: string) {
  const url = new URL(value || "https://openrouter.ai/api/v1");
  if (
    url.protocol !== "https:" ||
    !["openrouter.ai", "eu.openrouter.ai", "us.openrouter.ai"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash ||
    url.pathname.replace(/\/$/, "") !== "/api/v1"
  )
    throw new Error("Use an official OpenRouter API base URL.");
  return url.toString().replace(/\/$/, "");
}
export function modelTimeouts(env: Record<string, string | undefined> = {}) {
  const bounded = (name: string, maximum: number) => {
    const value = Number(env[name]);
    return Number.isSafeInteger(value) && value > 0 ? Math.min(value, maximum) : maximum;
  };
  return {
    totalMs: bounded("LLM_TOTAL_TIMEOUT_MS", 90000),
    firstContentMs: bounded("LLM_FIRST_CONTENT_TIMEOUT_MS", 20000),
    idleMs: bounded("LLM_IDLE_TIMEOUT_MS", 15000),
  };
}
