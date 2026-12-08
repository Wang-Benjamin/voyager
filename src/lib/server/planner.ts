import "server-only";
import { googleRoute, haversine } from "./google";
import { placePricing } from "./place-pricing";
import { demoCandidates, makeDemoTrip } from "../domain/demo";
import { checkAppointments, clock, minutes, minorDigits, toMinor } from "../domain/itinerary";
import {
  itinerarySchema,
  tripDates,
  type Itinerary,
  type TripInput,
  type PlaceCandidate,
  type RevisionResult,
  type DayReview,
  type Refinement,
  type Activity,
} from "../domain/schema";
import { isDemo, required } from "./config";
import { nearbyCafes, retrievePlaces } from "./places";
import { retrievePlaces as geoCostPlaces } from "./geoapify";
import {
  providerJson,
  ProviderResponseError,
  ProviderRequestError,
  ProviderTransportError,
} from "./http";
import { consumePlanningQuota } from "./quotas";
import { AppError } from "./errors";
import { type PlanningStage, type PlanningPreview } from "../domain/planning";
import {
  prepareModelInput,
  revisionConditions,
  revisionProse,
  planningMessages,
  DayPreviewParser,
  type ModelOutput,
} from "./model-input";
import { type ChatMetrics } from "./chat-stream";
import {
  defaultPlanningModel,
  routingModels,
  rateLimitRetries,
  freeModelProviderPreferences,
  openrouterBase,
  modelTimeouts,
} from "./openrouter-config";
import { retryRateLimit } from "./rate-limit-retry";
import { planningModels, coolDownModel } from "./planning-models";
import { basicPlan } from "./basic-planner";
import { fitPlaceSchedule } from "./place-schedule";
import { activityRecommendations } from "./activity-recommendations";
import { enrichMissingPrices } from "./price-estimates";
import { enrichOfficialTicketPrices } from "./official-ticket-enrichment";
import type {
  OfficialMenuEvidence,
  OfficialWebsiteEvidence,
} from "../domain/official-ticket-price";
import {
  coffeeGoal,
  replaceCoffeeGoal,
  specificCoffeeVenue,
  coffeeWindows,
  coffeeEdit,
  isCoffeePlace,
  walkingTrials,
  alreadyScheduled,
  addedRepeat,
  costEdit,
  costGoal,
  applyRevisionEdits,
  checkRequestedGoals,
  revisionRequests,
  RevisionConflict,
  scheduleIssue,
  verifyWalking,
} from "./revision";

type GenerationOptions = {
  onProgress?: (stage: PlanningStage) => void;
  onPreview?: (days: PlanningPreview[]) => void;
  signal?: AbortSignal;
  requestId?: string;
  privateValues?: string[];
  deadlineAt?: number;
};
class InvalidModelOutput extends Error {}
type Completion = { choices?: { message?: { content?: string | null } }[]; model?: string };
function timeoutError() {
  return new AppError(
    504,
    "PROVIDER_TIMEOUT",
    "The travel service took too long. Your preferences are kept here. Please try again in a moment.",
    true,
  );
}
function deadline(signal: AbortSignal | undefined, ms: number) {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
}

function canFailover(error: unknown) {
  if (error instanceof ProviderResponseError)
    return (
      !error.contentReceived &&
      [
        "invalid_json_response",
        "invalid_stream_frame",
        "incomplete_stream",
        "empty_response",
        "interrupted_response",
      ].includes(error.reason)
    );
  if (error instanceof ProviderTransportError)
    return !error.contentReceived && error.timeoutPhase !== "total";
  if (error instanceof ProviderRequestError)
    return (
      !error.contentReceived &&
      ([404, 408, 500, 502, 503, 504].includes(error.providerStatus) ||
        (error.providerStatus === 400 &&
          error.diagnostic.reasons.some((reason) =>
            [
              "reasoning_required",
              "structured_output",
              "token_limit",
              "model_unavailable",
              "no_eligible_endpoint",
            ].includes(reason),
          )))
    );
  return false;
}

async function askModel(
  input: TripInput,
  candidates: PlaceCandidate[],
  dates: string[],
  context?: Parameters<typeof planningMessages>[4],
  options: GenerationOptions = {},
): Promise<ModelOutput> {
  const model = process.env.OPENROUTER_MODEL?.trim() || defaultPlanningModel;
  let models: string[];
  try {
    models = routingModels(model, process.env.OPENROUTER_FALLBACK_MODELS);
  } catch {
    throw new AppError(
      503,
      "FREE_MODEL_REQUIRED",
      "The app owner needs to configure up to three free models before planning is available.",
    );
  }
  let provider: ReturnType<typeof freeModelProviderPreferences>;
  try {
    provider = freeModelProviderPreferences(process.env);
  } catch {
    throw new AppError(
      503,
      "PROVIDER_SETUP",
      "This service isn't ready yet. The app owner needs to check its privacy configuration.",
    );
  }
  const apiKey = required("OPENROUTER_API_KEY");
  const requestId = options.requestId ?? crypto.randomUUID();
  const started = performance.now();
  const timeouts = modelTimeouts(process.env);
  const totalTimeout = timeouts.totalMs;
  const deadlineAt = started + totalTimeout;
  const signal = deadline(options.signal, totalTimeout);
  const retryState = { used: 0 };
  const maxRetries = rateLimitRetries(process.env.LLM_MAX_429_RETRIES);
  const routes = await planningModels(models);
  signal.throwIfAborted();
  let routeIndex = 0;
  let failovers = 0;
  const advanceModel = (reason: string) => {
    if (failovers >= 2 || routeIndex + 1 >= routes.length || deadlineAt - performance.now() < 10000)
      return false;
    const previous = routes[routeIndex].id;
    coolDownModel(previous);
    routeIndex++;
    failovers++;
    console.info(
      JSON.stringify({
        event: "llm_model_failover",
        requestId,
        previousModel: previous,
        nextModel: routes[routeIndex].id,
        reason,
        remainingMs: Math.max(0, Math.round(deadlineAt - performance.now())),
      }),
    );
    return true;
  };
  let requestAttempt = 0;
  const completed: ModelOutput = { clarification: null, limitations: [], days: [] };
  const completedPreviews: PlanningPreview[] = [];
  const tripDateList = tripDates(input.startDate, input.endDate);
  const budget = toMinor(input.budget, input.currency);
  const batchSize = !context && input.pace === "intensive" ? 2 : 3;
  const batchCount = Math.ceil(dates.length / batchSize);
  const candidateNames = new Map(candidates.map((place) => [place.id, place.name]));

  async function generateBatch(dates: string[], batchIndex: number): Promise<ModelOutput> {
    const usedPlaces = new Set(
      completed.days.flatMap((day) => day.activities.map((item) => item.candidateId)),
    );
    const prepared = prepareModelInput(
      input,
      [...candidates].sort((a, b) => Number(usedPlaces.has(a.id)) - Number(usedPlaces.has(b.id))),
      dates,
      Boolean(context),
    );
    const batchBudget = dates.reduce((sum, date) => {
      const index = tripDateList.indexOf(date);
      return (
        sum +
        Math.floor((budget * (index + 1)) / tripDateList.length) -
        Math.floor((budget * index) / tripDateList.length)
      );
    }, 0);
    let maxTokens = prepared.maxTokens;
    const messages = planningMessages(
      {
        ...input,
        startDate: dates[0],
        endDate: dates.at(-1)!,
        budget: batchBudget / 10 ** minorDigits(input.currency),
      },
      dates,
      prepared.candidates,
      completed.days.map((day) => ({
        date: day.date,
        names: day.activities.map((item) => candidateNames.get(item.candidateId)!),
      })),
      context,
      options.privateValues,
      context ? prepared.aliases : undefined,
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal.aborted && signal.reason?.name === "TimeoutError") throw timeoutError();
      signal.throwIfAborted();
      if (attempt && deadlineAt - performance.now() < 10000) break;
      if (attempt) options.onPreview?.([...completedPreviews]);
      options.onProgress?.("planning_days");
      try {
        return await retryRateLimit(
          async () => {
            while (true) {
              signal.throwIfAborted();
              await consumePlanningQuota();
              signal.throwIfAborted();
              requestAttempt++;
              const route = routes[routeIndex];
              const outputLimit = Math.min(maxTokens, route.maxTokens);
              const previews: PlanningPreview[] = [];
              const previewParser = new DayPreviewParser((value) => {
                const parsed = prepared.day.safeParse(value);
                if (!parsed.success || parsed.data.date !== dates[previews.length]) return;
                previews.push({
                  date: parsed.data.date,
                  title: parsed.data.title,
                  stops: parsed.data.activities.map((activity) => ({
                    name: prepared.aliases.get(activity.candidateId)?.name ?? "Existing stop",
                    startTime: activity.startTime,
                  })),
                });
                options.onPreview?.([...completedPreviews, ...previews]);
              });
              let metrics: ChatMetrics = {};
              let outcome = "provider_error";
              try {
                const response = await providerJson<Completion>(
                  `${openrouterBase(process.env.OPENROUTER_BASE_URL)}/chat/completions`,
                  {
                    method: "POST",
                    signal,
                    headers: {
                      Authorization: `Bearer ${apiKey}`,
                      "Content-Type": "application/json",
                      "X-Title": "Voyager",
                    },
                    body: JSON.stringify({
                      model: route.id,
                      stream: true,
                      messages,
                      max_tokens: outputLimit,
                      temperature: route.temperature,
                      reasoning: route.reasoning,
                      stream_options: { include_usage: true },
                      response_format: {
                        type: "json_schema",
                        json_schema: {
                          name: "itinerary",
                          strict: true,
                          schema: prepared.jsonSchema,
                        },
                      },
                      provider,
                    }),
                  },
                  totalTimeout,
                  "chat-stream",
                  {
                    requestId,
                    firstContentTimeout: timeouts.firstContentMs,
                    idleTimeout: timeouts.idleMs,
                    onContent: (delta) => previewParser.push(delta),
                    onMetrics: (value) => {
                      metrics = value;
                    },
                  },
                );
                try {
                  const content = response.choices?.[0]?.message?.content;
                  if (!content) throw new Error("Empty response");
                  const output: ModelOutput = prepared.schema.parse(JSON.parse(content));
                  const explanation =
                    output.kind === "clarification" || output.kind === "no_change";
                  if (
                    context &&
                    (explanation
                      ? !output.message || output.days.length !== 0
                      : output.message !== null)
                  )
                    throw new Error("Inconsistent revision outcome");
                  if (
                    !explanation &&
                    !output.clarification &&
                    (output.days.length !== dates.length ||
                      output.days.some((day, index) => day.date !== dates[index]))
                  )
                    throw new Error("Incorrect trip dates");
                  const prose = (message: string, date?: string) => {
                    if (!context) return message;
                    const day = context.trip.days.find(
                      (d) => d.date === (date ?? (dates.length === 1 ? dates[0] : "")),
                    );
                    return revisionProse(message, prepared.aliases, day);
                  };
                  outcome = "success";
                  return {
                    ...output,
                    message: output.message ? prose(output.message) : null,
                    clarification: output.clarification ? prose(output.clarification) : null,
                    limitations: output.limitations.map((note) => prose(note)),
                    days: output.days.map((day) => ({
                      ...day,
                      title: prose(day.title, day.date),
                      activities: day.activities.map((activity) => ({
                        ...activity,
                        description: prose(activity.description, day.date).slice(0, 1000),
                        candidateId:
                          prepared.aliases.get(activity.candidateId)?.id ?? activity.candidateId,
                        ...(activity.alternatives && {
                          alternatives: activity.alternatives.map((alternative) => ({
                            ...alternative,
                            candidateId:
                              prepared.aliases.get(alternative.candidateId)?.id ??
                              alternative.candidateId,
                          })),
                        }),
                      })),
                    })),
                  };
                } catch {
                  outcome = "invalid_output";
                  throw new InvalidModelOutput();
                }
              } catch (error) {
                signal.throwIfAborted();
                const exhaustedOutput =
                  (attempt === 1 && error instanceof InvalidModelOutput) ||
                  (error instanceof ProviderResponseError &&
                    error.reason === "output_truncated" &&
                    (attempt === 1 || outputLimit === route.maxTokens));
                if (canFailover(error) || exhaustedOutput) {
                  coolDownModel(route.id);
                  if (advanceModel(error instanceof AppError ? error.code : "provider_error")) {
                    options.onPreview?.([...completedPreviews]);
                    continue;
                  }
                }
                throw error;
              } finally {
                console.info(
                  JSON.stringify({
                    event: "llm_request_completed",
                    requestId,
                    routingMode: model === defaultPlanningModel ? "automatic" : "configured",
                    requestedModel: route.id,
                    requestedModels: routes.map((route) => route.id),
                    requireZdr: provider.zdr,
                    dataCollection: provider.data_collection,
                    attempt: requestAttempt,
                    validationAttempt: attempt + 1,
                    batchIndex: batchIndex + 1,
                    batchCount,
                    outcome,
                    candidateCount: prepared.aliases.size,
                    dayCount: dates.length,
                    maxTokens: outputLimit,
                    reasoningEnabled: route.reasoning ? false : undefined,
                    ...metrics,
                  }),
                );
              }
            }
          },
          {
            signal,
            deadlineAt,
            maxRetries,
            state: retryState,
            onRetry(retry, delayMs) {
              coolDownModel(routes[routeIndex].id, delayMs);
              advanceModel("rate_limit");
              options.onPreview?.([...completedPreviews]);
              options.onProgress?.("planning_days");
              console.info(
                JSON.stringify({
                  event: "llm_retry_scheduled",
                  requestId,
                  retry,
                  delayMs,
                  remainingMs: Math.max(0, Math.round(deadlineAt - performance.now())),
                }),
              );
            },
          },
        );
      } catch (error) {
        if (signal.aborted && signal.reason?.name === "TimeoutError") throw timeoutError();
        signal.throwIfAborted();
        if (
          error instanceof ProviderRequestError &&
          error.providerStatus === 429 &&
          !error.diagnostic.reasons.includes("daily_limit")
        )
          coolDownModel(
            routes[routeIndex].id,
            Math.max(
              (error.diagnostic.retryAfterSeconds ?? 0) * 1000,
              error.diagnostic.rateLimit?.remaining === 0
                ? Date.parse(error.diagnostic.rateLimit.resetAt ?? "") - Date.now() || 0
                : 0,
            ),
          );
        if (error instanceof ProviderResponseError && error.reason === "output_truncated") {
          if (attempt || deadlineAt - performance.now() < 10000) throw error;
          maxTokens = Math.min(routes[routeIndex].maxTokens, maxTokens * 2);
          console.info(
            JSON.stringify({
              event: "llm_output_retry_scheduled",
              requestId,
              batchIndex: batchIndex + 1,
              reason: "output_truncated",
              maxTokens,
              remainingMs: Math.max(0, Math.round(deadlineAt - performance.now())),
            }),
          );
          continue;
        }
        if (!(error instanceof InvalidModelOutput)) throw error;
        if (!attempt)
          messages.push({
            role: "user",
            content:
              "The previous response did not match the schema, requested dates, or candidate IDs. Correct these issues and return the complete JSON.",
          });
      }
    }
    throw new AppError(
      502,
      "GENERATION_INVALID",
      "The suggested plan wasn't complete enough to use. Your current trip is unchanged. Please try again.",
      true,
    );
  }

  for (let index = 0; index < batchCount; index++) {
    const output = await generateBatch(
      dates.slice(index * batchSize, (index + 1) * batchSize),
      index,
    );
    if (output.clarification || output.kind === "no_change" || output.kind === "clarification")
      return { ...output, days: [] };
    if (context) completed.kind = "proposal";
    completed.days.push(...output.days);
    completed.limitations = [...new Set([...completed.limitations, ...output.limitations])];
    completedPreviews.push(
      ...output.days.map((day) => ({
        date: day.date,
        title: day.title,
        stops: day.activities.map((item) => ({
          name: candidateNames.get(item.candidateId)!,
          startTime: item.startTime,
        })),
      })),
    );
  }
  options.onProgress?.("checking_plan");
  return completed;
}
function activityFromPlace(
  candidate: PlaceCandidate,
  item: Pick<
    ModelOutput["days"][number]["activities"][number],
    "description" | "startTime" | "duration" | "cost" | "costBasis"
  >,
): Activity {
  const pricing = placePricing(candidate);
  const useSourcePrice =
    candidate.source.provider === "google" || pricing.cost !== null || Boolean(pricing.costRange);
  return {
    id: crypto.randomUUID(),
    name: candidate.name,
    description: item.description,
    category: candidate.category,
    startTime: item.startTime,
    duration: item.duration,
    cost: candidate.source.provider === "google" ? null : item.cost,
    costBasis: item.costBasis,
    costStatus:
      item.cost === null || candidate.source.provider === "google" ? "unknown" : "estimated",
    ...(useSourcePrice ? pricing : {}),
    address: candidate.address,
    location: candidate.location,
    placeId: candidate.id,
    googlePlaceId: candidate.googlePlaceId ?? null,
    openingHours: candidate.openingHours,
    hours: candidate.hours,
    sources: [candidate.source],
  };
}
function hydrate(
  output: ModelOutput,
  candidates: PlaceCandidate[],
  input: TripInput,
  existing?: Itinerary,
  allowScheduleFallback = true,
): Itinerary["days"] {
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const scheduledIds = new Set(
    output.days.flatMap((day) => day.activities.map((item) => item.candidateId)),
  );
  const days = output.days.map((day) => ({
    id: existing?.days.find((old) => old.date === day.date)?.id ?? crypto.randomUUID(),
    date: day.date,
    title: day.title,
    activities: fitPlaceSchedule(
      day.activities.map((item) => {
        const candidate = byId.get(item.candidateId)!;
        return activityFromPlace(candidate, item);
      }),
      day.date,
      input,
    ).map((activity) => ({
      ...activity,
      alternatives: activityRecommendations(
        activity,
        day.activities.find((item) => item.candidateId === activity.placeId)?.alternatives,
        candidates,
        scheduledIds,
        day.date,
      ),
    })),
  }));
  if (allowScheduleFallback && days.some((day) => !day.activities.length)) {
    const replacements = hydrate(basicPlan(input, candidates), candidates, input, existing, false);
    return days.map((day) =>
      day.activities.length
        ? day
        : {
            ...day,
            activities:
              replacements.find((replacement) => replacement.date === day.date)?.activities ?? [],
          },
    );
  }
  return days;
}
async function buildTrip(input: TripInput, options: GenerationOptions = {}): Promise<Itinerary> {
  options.onProgress?.("finding_places");
  if (isDemo()) {
    options.onProgress?.("planning_days");
    const sample = makeDemoTrip(input);
    if (!sample)
      throw new AppError(
        422,
        "DEMO_DESTINATION",
        "The local sample supports Lisbon, Paris, and Tokyo. Choose one of these cities to try the planner.",
        false,
        { destination: "Try Lisbon, Paris, or Tokyo in demo mode." },
      );
    options.onProgress?.("checking_plan");
    return itinerarySchema.parse(sample);
  }
  const placesStarted = performance.now();
  const collection = await retrievePlaces(input);
  console.info(
    JSON.stringify({
      event: "planning_places_retrieved",
      requestId: options.requestId,
      durationMs: Math.round(performance.now() - placesStarted),
      cache: collection.cacheStatus ?? "unknown",
      candidateCount: collection.candidates.length,
    }),
  );
  let output: ModelOutput;
  let generationMethod: "ai" | "basic" = "ai";
  try {
    output = await askModel(
      input,
      collection.candidates,
      tripDates(input.startDate, input.endDate),
      undefined,
      options,
    );
  } catch (error) {
    options.signal?.throwIfAborted();
    if (
      !(error instanceof AppError) ||
      ![
        "AI_MODELS_UNAVAILABLE",
        "FREE_MODEL_REQUIRED",
        "SERVICE_NOT_CONFIGURED",
        "PROVIDER_LIMIT",
        "PROVIDER_POLICY",
        "PROVIDER_SETUP",
        "PROVIDER_TIMEOUT",
        "PROVIDER_UNAVAILABLE",
        "PROVIDER_FAILED",
        "PROVIDER_RESPONSE",
        "GENERATION_INVALID",
        "QUOTA_REACHED",
      ].includes(error.code)
    )
      throw error;
    generationMethod = "basic";
    options.onPreview?.([]);
    output = basicPlan(input, collection.candidates);
    options.onProgress?.("checking_plan");
    console.info(
      JSON.stringify({
        event: "planning_basic_fallback",
        requestId: options.requestId,
        reason: error.code,
      }),
    );
  }
  if (output.clarification) throw new AppError(422, "CLARIFICATION", output.clarification);
  // Pack short batch notes without dropping any when all five batches return four notes.
  const limitations: string[] = [];
  for (const note of output.limitations) {
    const last = limitations.at(-1);
    if (last && last.length + note.length + 1 <= 500)
      limitations[limitations.length - 1] += ` ${note}`;
    else limitations.push(note);
  }
  const now = new Date().toISOString();
  const itinerary = itinerarySchema.parse({
    id: crypto.randomUUID(),
    title: `${input.destination.split(",")[0]}, at your pace`,
    input,
    timezone: collection.timezone,
    generationMethod,
    days: hydrate(output, collection.candidates, input),
    limitations: [
      ...limitations,
      "Prices and travel durations are estimates. Verify opening hours, dietary suitability, and accessibility before traveling.",
    ],
    schemaVersion: 1,
    revision: 0,
    createdAt: now,
    updatedAt: now,
  });
  const remainingPriceTime = () =>
    options.deadlineAt === undefined
      ? undefined
      : Math.max(1, options.deadlineAt - performance.now() - 1500);
  const remaining = remainingPriceTime();
  const menuEvidence = new Map<string, OfficialMenuEvidence>();
  const websiteEvidence = new Map<string, OfficialWebsiteEvidence>();
  const priced = await enrichOfficialTicketPrices(itinerary, {
    signal: options.signal,
    requestId: options.requestId,
    timeBudgetMs: remaining === undefined ? 18000 : Math.min(18000, Math.max(0, remaining - 8000)),
    officialWebsites: collection.officialWebsites,
    menuEvidence,
    websiteEvidence,
  });
  return enrichMissingPrices(priced, {
    ...options,
    timeBudgetMs: remainingPriceTime(),
    menuEvidence,
    websiteEvidence,
  });
}
export async function generateTrip(
  input: TripInput,
  options: GenerationOptions = {},
): Promise<Itinerary> {
  const started = performance.now();
  const requestId = options.requestId ?? crypto.randomUUID();
  const signal = deadline(options.signal, 115000);
  let stage: PlanningStage = "finding_places";
  let stageStarted = started;
  const stages = { finding_places: 0, planning_days: 0, checking_plan: 0 };
  let outcome = "error";
  try {
    const result = await buildTrip(input, {
      ...options,
      signal,
      requestId,
      deadlineAt: started + 115000,
      onProgress(next) {
        const now = performance.now();
        stages[stage] += now - stageStarted;
        stageStarted = now;
        stage = next;
        options.onProgress?.(next);
      },
    });
    outcome = result.generationMethod === "basic" ? "basic_fallback" : "success";
    return result;
  } catch (error) {
    if (options.signal?.aborted) outcome = "cancelled";
    if (signal.aborted && signal.reason?.name === "TimeoutError") throw timeoutError();
    throw error;
  } finally {
    stages[stage] += performance.now() - stageStarted;
    console.info(
      JSON.stringify({
        event: "itinerary_generation_completed",
        requestId,
        outcome,
        durationMs: Math.round(performance.now() - started),
        stages: Object.fromEntries(
          Object.entries(stages).map(([key, value]) => [key, Math.round(value)]),
        ),
      }),
    );
  }
}
export async function reviseTrip(
  baseline: Itinerary,
  dayIds: string[],
  feedback: string,
  options: GenerationOptions & { refinement?: Refinement } = {},
): Promise<RevisionResult> {
  const refinement = options.refinement;
  let trip = baseline;
  let validatingProposal = false;
  if (
    !dayIds.length ||
    new Set(dayIds).size !== dayIds.length ||
    dayIds.some((id) => !trip.days.some((day) => day.id === id))
  )
    throw new AppError(400, "INVALID_SCOPE", "Select the days you want to change.");
  try {
    if (refinement) {
      if (
        refinement.days.length !== dayIds.length ||
        dayIds.some(
          (id) =>
            !refinement.days.some(
              (d) => d.id === id && baseline.days.some((b) => b.id === id && b.date === d.date),
            ),
        )
      )
        throw new RevisionConflict("The previous suggestion does not match the selected days.");
      trip = itinerarySchema.parse({
        ...baseline,
        days: baseline.days.map((original) => {
          const prior = refinement.days.find((d) => d.id === original.id);
          if (!prior) return original;
          const activities = [...prior.activities];
          // A follow-up may refer to the original stop that the preview replaced.
          for (const pair of refinement.conditions[prior.id]?.replacements ?? []) {
            const old = original.activities.find((a) => a.id === pair.from);
            const index = activities.findIndex((a) => a.id === pair.to);
            if (
              old &&
              index >= 0 &&
              feedback.split(/[,;.!?]|\band\b|\bbut\b/i).some(
                (clause) =>
                  clause
                    .trim()
                    .replace(/^(?:please\s+)?(?:keep|retain|preserve)\s+/i, "")
                    .toLowerCase() === old.name.toLowerCase(),
              )
            )
              activities[index] = old;
          }
          return { ...prior, activities };
        }),
      });
      const conflict = checkAppointments(baseline, trip);
      if (conflict) throw new RevisionConflict(conflict);
    }
    const requests = revisionRequests(trip, dayIds, feedback);
    const explicitWalking = new Set([...requests].filter(([, r]) => r.walking).map(([id]) => id));
    const furtherWalking = new Set<string>();
    for (const [id, request] of requests) {
      const prior = refinement?.conditions[id];
      if (!prior) continue;
      for (const lockedId of prior.fixed) request.locked.add(lockedId);
      for (const keptId of prior.keptPlaces ?? []) request.keptPlaces.add(keptId);
      request.keepPlaces ||= Boolean(prior.keepPlaces);
      request.walking ||= prior.walking;
      if (prior.firstStart && !request.first) {
        const first = trip.days.find((day) => day.id === id)?.activities[0];
        if (first) request.first = { time: minutes(first.startTime), exact: true };
      }
      if (request.walking && /(?:try |use )?a different order/i.test(feedback)) {
        request.differentOrder = true;
        request.keepPlaces = true;
        request.remaining = request.remaining.filter(
          (s) => !/^(?:try |use )?a different order$/i.test(s),
        );
      }
    }
    const scope = [...requests.keys()];
    const selected = trip.days.filter((day) => scope.includes(day.id));
    const locked = new Set(
      [...requests.values()].flatMap((request) => [...request.locked, ...request.keptPlaces]),
    );
    const changes = new Map<string, Itinerary["days"][number]>();
    const costOnly =
      !refinement &&
      [...requests.values()].every(
        (r) =>
          !r.walking &&
          !r.first &&
          r.remaining.length &&
          r.remaining.every((c) => costGoal.test(c)),
      );
    const coffeeOnly =
      !refinement &&
      [...requests.values()].every(
        (r) =>
          !r.first &&
          !r.walking &&
          r.remaining.length === 1 &&
          (coffeeGoal.test(r.remaining[0]) || replaceCoffeeGoal.test(r.remaining[0])),
      );
    const searchCafes = coffeeOnly && !isDemo();
    const retrieved = searchCafes
      ? []
      : isDemo()
        ? (demoCandidates(trip.input.destination, true)?.candidates ?? [])
        : (
            await retrievePlaces(
              trip.input,
              [...requests.values()].some((r) => r.remaining.some((c) => costGoal.test(c))),
            ).catch((error: unknown) => {
              if (
                (coffeeOnly || costOnly) &&
                error instanceof AppError &&
                error.code === "INSUFFICIENT_PLACES"
              )
                return { candidates: [] };
              throw error;
            })
          ).candidates;
    const candidates = [...retrieved];
    const summaries: string[] = [];
    const review: Record<string, DayReview> = Object.fromEntries(
      scope.map((id) => [id, { replacements: [] }]),
    );
    const coffeeTargets = new Map<string, Activity>();
    if (coffeeOnly)
      for (const day of selected) {
        const request = requests.get(day.id)!;
        if (!replaceCoffeeGoal.test(request.remaining[0])) continue;
        const stops = day.activities.filter(
          (stop) =>
            stop.category === "food" &&
            (stop.description === "Coffee break." ||
              /(?:coffee break|\bcoffee\b|\bcaf[eé](?!\p{L})|\bespresso\b)/iu.test(stop.name)),
        );
        if (stops.length !== 1)
          return {
            kind: "clarification",
            message: stops.length
              ? "Which coffee stop should be replaced on " + day.date + "?"
              : "There is no coffee break to replace on " + day.date + ".",
          };
        const target = stops[0];
        if (
          request.locked.has(target.id) ||
          request.keptPlaces.has(target.id) ||
          request.keepPlaces
        )
          return {
            kind: "no_change",
            message:
              target.name +
              " is protected on " +
              day.date +
              ". Unlock it or remove the keep request before replacing it.",
          };
        coffeeTargets.set(day.id, target);
      }
    const coffeeDays = selected.map((day) => ({
      ...day,
      activities: day.activities.filter((a) => a.id !== coffeeTargets.get(day.id)?.id),
    }));
    const coffeeSlots = Object.fromEntries(
      await Promise.all(
        coffeeDays
          .filter((day) =>
            requests
              .get(day.id)!
              .remaining.some((c) => coffeeGoal.test(c) || replaceCoffeeGoal.test(c)),
          )
          .map(async (day) => {
            const legs =
              isDemo() || process.env.GOOGLE_MAPS_SERVER_API_KEY
                ? await googleRoute(day.activities, trip.input.transport, false, options.signal)
                    .then((r) => r.legs)
                    .catch(() => {
                      options.signal?.throwIfAborted();
                      return [];
                    })
                : [];
            return [day.date, coffeeWindows(day, trip.input.transport, legs)] as const;
          }),
      ),
    );

    const lookupFailed = new Set<string>();
    if (searchCafes) {
      for (const day of coffeeDays) {
        for (const slot of coffeeSlots[day.date]) {
          const index = day.activities.findIndex(
            (a) => clock(minutes(a.startTime) + a.duration) === slot.start,
          );
          const from = day.activities[index]?.location,
            to = day.activities[index + 1]?.location;
          if (!from || !to) continue;
          const middle = { lat: (from.lat + to.lat) / 2, lng: (from.lng + to.lng) / 2 };
          const centers = haversine(from, to) > 3500 ? [from, middle, to] : [middle];
          for (const center of centers) {
            options.signal?.throwIfAborted();
            try {
              for (const place of await nearbyCafes(center)) {
                if (!candidates.some((p) => p.id === place.id))
                  candidates.push({ ...place, isCafe: true });
              }
            } catch {
              options.signal?.throwIfAborted();
              lookupFailed.add(day.id);
            }
          }
        }
      }
    }
    const repeatRequest = [...(refinement?.history ?? []), feedback].join("; ");
    const walkingDays = selected.filter((day) => requests.get(day.id)?.walking);
    const modelCandidates =
      walkingDays.length === selected.length
        ? candidates.filter((place) =>
            walkingDays.some(
              (day) =>
                !alreadyScheduled(
                  { ...place, placeId: place.id, googlePlaceId: place.googlePlaceId ?? null },
                  trip.days.filter((other) => other.id !== day.id),
                  repeatRequest,
                ),
            ),
          )
        : candidates;
    const output = await askModel(
      trip.input,
      modelCandidates,
      selected.map((d) => d.date),
      {
        trip,
        feedback,
        locked,
        history: refinement?.history,
        confirmedGoal: costOnly
          ? "Lower the cost of the selected dates. Choose the alternative for the traveler."
          : undefined,
        coffeeSlots: Object.keys(coffeeSlots).length ? coffeeSlots : undefined,
      },
      options,
    );
    const skipped = new Map<string, string>();
    if (costOnly || coffeeOnly) {
      validatingProposal = true;
      let checkedSecondary = false;
      const patches = [];
      for (const day of selected) {
        const request = requests.get(day.id)!;
        const suggestions = output.days.find((p) => p.date === day.date)?.activities ?? [];
        let activities: ModelOutput["days"][number]["activities"] = [];
        try {
          if (coffeeOnly) {
            const target = coffeeTargets.get(day.id);
            const clause = request.remaining[0];
            const edit = coffeeEdit(
              trip,
              coffeeDays.find((d) => d.id === day.id)!,
              coffeeSlots[day.date],
              candidates.filter(
                (place) =>
                  !target ||
                  (place.id !== target.placeId &&
                    (!place.googlePlaceId || place.googlePlaceId !== target.googlePlaceId)),
              ),
              suggestions,
              /fancy|upscale|specialty/i.test(clause),
            );
            if (edit.candidateId === "coffeeBreak" && (target || specificCoffeeVenue.test(clause)))
              throw new RevisionConflict(
                lookupFailed.has(day.id)
                  ? "The cafe search was unavailable on " +
                      day.date +
                      ". Try again to find a different coffee stop."
                  : "No different cafe fits the available times on " + day.date + ".",
              );
            activities = [
              { ...edit, target: target ? "s" + (day.activities.indexOf(target) + 1) : null },
            ];
          } else {
            let choice = costEdit(trip, day, request, candidates, suggestions);
            if (
              !choice.edit &&
              choice.eligible &&
              !checkedSecondary &&
              !isDemo() &&
              process.env.GEOAPIFY_API_KEY &&
              !candidates.some((p) => p.source.provider === "geoapify")
            ) {
              checkedSecondary = true;
              // A successful Google search can still lack prices. Geoapify can supply explicit OSM fee evidence.
              const extra = await geoCostPlaces(trip.input, true).catch(() => undefined);
              options.signal?.throwIfAborted();
              if (extra) {
                candidates.push(
                  ...extra.candidates.filter(
                    (p) => !candidates.some((existing) => existing.id === p.id),
                  ),
                );
                choice = costEdit(trip, day, request, candidates, suggestions);
              }
            }
            if (!choice.edit) throw new RevisionConflict(choice.reason);
            activities = [choice.edit];
          }
        } catch (error) {
          if (!(error instanceof RevisionConflict)) throw error;
          skipped.set(day.id, error.message);
        }
        patches.push({
          date: day.date,
          title: day.title,
          conditions: {
            fixedStops: [],
            firstStart: null,
            lessWalking: false,
            walkingSubject: null,
          },
          activities,
        });
      }
      if (skipped.size === selected.length)
        return { kind: "no_change", message: [...skipped.values()].join(" ") };
      output.days = patches;
      output.kind = "proposal";
    }
    if (
      output.kind === "no_change" &&
      !refinement &&
      walkingDays.length === selected.length &&
      walkingDays.every((day) => {
        const request = requests.get(day.id)!;
        return !request.first && !request.remaining.length;
      })
    ) {
      output.kind = "proposal";
      output.days = walkingDays.map((day) => ({
        date: day.date,
        title: day.title,
        conditions: { fixedStops: [], firstStart: null, lessWalking: false, walkingSubject: null },
        activities: [],
      }));
    }
    if ((output.kind === "clarification" || output.kind === "no_change") && output.message)
      return { kind: output.kind, message: output.message };
    validatingProposal = true;
    for (const patch of output.days) {
      const original = selected.find((d) => d.date === patch.date)!;
      const request = requests.get(original.id)!;
      const conditions = revisionConditions.parse(patch.conditions);
      const earlier = refinement?.conditions[original.id];
      const soleWalkingGoal =
        earlier?.walking && !earlier.firstStart && !earlier.goalClauses.length;

      if (
        conditions.lessWalking &&
        !explicitWalking.has(original.id) &&
        !soleWalkingGoal &&
        !(
          conditions.walkingSubject?.trim() &&
          conditions.walkingSubject.trim().toLowerCase() !== feedback.trim().toLowerCase() &&
          feedback.toLowerCase().includes(conditions.walkingSubject.toLowerCase())
        )
      ) {
        return {
          kind: "clarification",
          message: "What would you like less of: walking, spending, or scheduled activities?",
        };
      }
      if (earlier?.walking && conditions.lessWalking) furtherWalking.add(original.id);
      changes.set(
        original.id,
        applyRevisionEdits(
          original,
          patch,
          candidates,
          request,
          (place, edit) => ({ ...activityFromPlace(place, edit), ...placePricing(place) }),
          review[original.id].replacements,
        ),
      );
    }
    const confirmedDays = new Map<string, Itinerary["days"][number]>();
    for (const original of selected) {
      const baseDay = baseline.days.find((d) => d.id === original.id)!;
      const prior = refinement?.conditions[original.id];
      const request = requests.get(original.id)!;
      let day = changes.get(original.id)!;
      if (skipped.has(day.id)) {
        summaries.push(skipped.get(day.id)!);
        continue;
      }
      const addedCoffee = day.activities.find(
        (a) =>
          !original.activities.some((old) => old.id === a.id) &&
          (a.name === "Coffee break" ||
            candidates.some((p) => p.id === a.placeId && isCoffeePlace(p))),
      );
      if (request.remaining.some((c) => coffeeGoal.test(c) || replaceCoffeeGoal.test(c))) {
        if (!addedCoffee)
          throw new RevisionConflict(
            "The proposal did not add a coffee break on " + day.date + ".",
          );
        summaries.push(
          addedCoffee.placeId
            ? "Coffee break at " +
                addedCoffee.name +
                " at " +
                addedCoffee.startTime +
                "." +
                (!addedCoffee.hours ? " Opening hours are unknown." : "") +
                (addedCoffee.costStatus === "unknown" ? " Price unavailable." : "")
            : "Coffee break at " +
                addedCoffee.startTime +
                " · location TBD. " +
                (lookupFailed.has(day.id)
                  ? "The nearby café search was unavailable."
                  : "No nearby café could be scheduled within this gap."),
        );
      }
      if (request.walking) {
        const otherDays = trip.days
          .filter((d) => d.id !== day.id)
          .map(
            (d) =>
              confirmedDays.get(d.id) ??
              (requests.has(d.id) && !requests.get(d.id)?.walking ? (changes.get(d.id) ?? d) : d),
          );
        const eligible = candidates.filter(
          (place) =>
            !alreadyScheduled(
              { ...place, placeId: place.id, googlePlaceId: place.googlePlaceId ?? null },
              otherDays,
              repeatRequest,
            ),
        );
        const canTryAlternatives = !refinement && !request.first && !request.remaining.length;
        const alternatives = (
          canTryAlternatives
            ? walkingTrials(trip, original, day, request, eligible, (p, a) => ({
                ...activityFromPlace(p, { ...a, description: "", cost: null }),
                ...placePricing(p),
              }))
            : [day]
        ).filter(
          (trial) =>
            !addedRepeat(original, trial, otherDays, repeatRequest) &&
            (!request.differentOrder ||
              trial.activities.some((a, i) => a.id !== original.activities[i]?.id)),
        );
        if (!alternatives.length)
          throw new RevisionConflict(
            "No eligible shorter walking route was found on " + day.date + ".",
          );
        const result = await verifyWalking(
          trip,
          baseDay,
          day,
          options.signal,
          furtherWalking.has(original.id) ? original : undefined,
          alternatives,
        );
        if (day !== result.day) {
          day = result.day;
          review[day.id].replacements = day.activities.flatMap((a, i) =>
            original.activities.some((x) => x.id === a.id)
              ? []
              : [{ from: original.activities[i].id, to: a.id }],
          );
        }
        review[day.id].walking = result.walking;
        summaries.push(result.summary);
      }
      for (const activity of original.activities.filter((a) => request.locked.has(a.id))) {
        if (
          JSON.stringify(day.activities.find((a) => a.id === activity.id)) !==
          JSON.stringify(activity)
        )
          throw new RevisionConflict(
            "The proposal would change the fixed stop " + activity.name + " on " + day.date + ".",
          );
      }
      if (
        request.first &&
        (day.activities[0]?.id !== original.activities[0]?.id ||
          (request.first.exact
            ? day.activities[0].startTime !== clock(request.first.time)
            : minutes(day.activities[0].startTime) < request.first.time))
      )
        throw new RevisionConflict(
          "The proposal does not meet the requested first-stop time on " + day.date + ".",
        );
      for (const pair of prior?.replacements ?? []) {
        if (day.activities.some((a) => a.id === pair.from)) continue;
        const pairs = review[day.id].replacements!;
        const next = pairs.find((p) => p.from === pair.to);
        if (next) next.from = pair.from;
        else if (day.activities.some((a) => a.id === pair.to)) pairs.push(pair);
      }
      const verifiedGoals: string[] = [];
      const goalClauses = [...new Set([...(prior?.goalClauses ?? []), ...request.remaining])];
      review[day.id].goalClauses = goalClauses;
      review[day.id].budget = checkRequestedGoals(
        trip,
        baseDay,
        day,
        goalClauses,
        verifiedGoals,
        review[day.id].replacements,
      );
      review[day.id].verifiedGoals = verifiedGoals;
      review[day.id].firstStart = Boolean(request.first || prior?.firstStart);
      if (
        prior?.firstStart &&
        !request.first &&
        day.activities[0]?.startTime !== original.activities[0]?.startTime
      )
        throw new RevisionConflict("The refinement conflicts with the earlier first-stop time.");
      review[day.id].fixed = [...request.locked];
      review[day.id].keptPlaces = [...request.keptPlaces];
      review[day.id].keepPlaces = request.keepPlaces;
      for (const id of request.keptPlaces) {
        if (!day.activities.some((a) => a.id === id))
          throw new RevisionConflict(
            "The suggestion could not retain " +
              (original.activities.find((a) => a.id === id)?.name ?? "the requested stop") +
              ".",
          );
      }
      const issue = scheduleIssue(trip, day);
      if (issue) throw new RevisionConflict(issue);
      changes.set(day.id, day);
      confirmedDays.set(day.id, day);
    }
    if (
      selected.every(
        (day) =>
          JSON.stringify(changes.get(day.id)) ===
          JSON.stringify(refinement?.days.find((d) => d.id === day.id) ?? day),
      )
    )
      throw new RevisionConflict(
        "The suggested activities and times are identical to the current schedule for the selected days.",
      );
    const proposal = itinerarySchema.parse({
      ...trip,
      days: baseline.days.map(
        (d) => changes.get(d.id) ?? refinement?.days.find((prior) => prior.id === d.id) ?? d,
      ),
    });
    for (const day of proposal.days.filter((d) => requests.get(d.id)?.walking)) {
      const original = baseline.days.find((d) => d.id === day.id)!;
      const repeat = addedRepeat(
        original,
        day,
        proposal.days.filter((d) => d.id !== day.id),
        repeatRequest,
      );
      if (repeat) throw new RevisionConflict(repeat.name + " is already scheduled on another day.");
    }
    const conflict = checkAppointments(baseline, proposal);
    if (conflict) throw new RevisionConflict(conflict);
    return {
      kind: "proposal",
      proposal,
      dayIds: scope,
      review,
      baseRevision: trip.revision,
      summary: summaries.join(" ") || "Review the edits to your selected days.",
    };
  } catch (error) {
    if (error instanceof RevisionConflict) {
      const day = dayIds.length === 1 ? trip.days.find((d) => d.id === dayIds[0]) : undefined;
      return {
        kind: validatingProposal ? "no_change" : "clarification",
        message: revisionProse(error.message, new Map(), day),
      };
    }
    throw error;
  }
}
