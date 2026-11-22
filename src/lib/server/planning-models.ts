import "server-only";
import { providerJson } from "./http";
import { AppError } from "./errors";
import { openrouterBase, selectPlanningModels, type PlanningModel } from "./openrouter-config";

let cached: { base: string; expires: number; catalog: unknown } | undefined;
let pending: { base: string; task: Promise<unknown> } | undefined;
const cooldowns = new Map<string, number>();

export async function planningModels(requested: string[]): Promise<PlanningModel[]> {
  let base: string;
  try {
    base = openrouterBase(process.env.OPENROUTER_BASE_URL);
  } catch {
    throw new AppError(
      503,
      "PROVIDER_SETUP",
      "The app owner needs to check the AI service configuration.",
    );
  }
  let catalog: unknown;
  try {
    if (cached?.base === base && cached.expires > Date.now()) catalog = cached.catalog;
    else {
      if (!pending || pending.base !== base) {
        const task = providerJson<unknown>(`${base}/models`, {}, 4000).then((value) => {
          cached = { base, catalog: value, expires: Date.now() + 300000 };
          return value;
        });
        pending = { base, task };
        void task
          .finally(() => {
            if (pending?.task === task) pending = undefined;
          })
          .catch(() => {});
      }
      catalog = await pending.task;
    }
    const models = selectPlanningModels(catalog, requested);
    const available = models.filter((model) => (cooldowns.get(model.id) ?? 0) <= Date.now());
    if (available.length) return available.slice(0, 3);
  } catch (error) {
    if (error instanceof AppError && error.code === "PROVIDER_SETUP") throw error;
  }
  throw new AppError(
    503,
    "AI_MODELS_UNAVAILABLE",
    "No suitable free AI model is available right now. You can still create a basic itinerary.",
    true,
  );
}

export function coolDownModel(id: string, delayMs = 60000) {
  for (const [key, until] of cooldowns) if (until <= Date.now()) cooldowns.delete(key);
  if (cooldowns.size >= 100) cooldowns.delete(cooldowns.keys().next().value!);
  cooldowns.set(
    id,
    Math.max(cooldowns.get(id) ?? 0, Date.now() + Math.max(60000, Math.min(delayMs, 604800000))),
  );
}
