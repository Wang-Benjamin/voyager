import "server-only";
import { placePricing } from "./place-pricing";
import { z } from "zod";
import { demoCandidates, makeDemoTrip, reviseDemo } from "../domain/demo";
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
import { retrievePlaces } from "./places";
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
import {
  addCoffeeBreak,
  coffeeGoal,
  costGoal,
  lowerCostSwap,
  applyRevisionEdits,
  checkRequestedGoals,
  revisionRequests,
  RevisionConflict,
  scheduleIssue,
  setFirstTime,
  shorterWalk,
} from "./revision";

type GenerationOptions = {
  onProgress?: (stage: PlanningStage) => void;
  onPreview?: (days: PlanningPreview[]) => void;
  signal?: AbortSignal;
  requestId?: string;
  privateValues?: string[];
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
  context?: { trip: Itinerary; feedback: string; locked?: Set<string>; history?: string[] },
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
  const batchSize = 3;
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
                          schema: z.toJSONSchema(prepared.schema),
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
                  const output = prepared.schema.parse(JSON.parse(content));
                  if (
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
    if (output.clarification) return { ...output, days: [] };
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
    ...(candidate.source.provider === "google" ? placePricing(candidate) : {}),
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
    ),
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
  return itinerarySchema.parse({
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
    let collection: Awaited<ReturnType<typeof retrievePlaces>> | undefined;
    const places = async () => (collection ??= await retrievePlaces(trip.input)).candidates;
    const summaries: string[] = [];
    const skippedCostDays: string[] = [];
    const review: Record<string, DayReview> = Object.fromEntries(
      scope.map((id) => [id, { replacements: [] }]),
    );
    const modelClauses = (id: string) =>
      requests
        .get(id)!
        .remaining.filter((clause) => !costGoal.test(clause) && !coffeeGoal.test(clause));
    if (selected.some((day) => modelClauses(day.id).length)) {
      if (isDemo()) {
        for (const day of selected) {
          const remaining = modelClauses(day.id).join(" ");
          if (!remaining) continue;
          if (
            !/^(?:(?:make (?:this|the) day |add |more |a |with )*)(?:relaxed|slower|affordable|cheap|culture|museums?|parks?)(?: please)?$/i.test(
              remaining,
            )
          )
            throw new RevisionConflict(
              "The local demo could not interpret “" +
                remaining +
                "”. Try a specific first-stop time or connect AI planning.",
            );
          const revised = reviseDemo(trip, [day.id], remaining, review[day.id].replacements);
          changes.set(
            day.id,
            revised.days.find((d) => d.id === day.id)!,
          );
        }
      } else {
        const candidates = await places();
        const output = await askModel(
          trip.input,
          candidates,
          selected.filter((day) => modelClauses(day.id).length).map((d) => d.date),
          { trip, feedback, locked, history: refinement?.history },
          options,
        );
        if (output.clarification) return { kind: "clarification", message: output.clarification };
        for (const patch of output.days) {
          const original = selected.find((d) => d.date === patch.date)!;
          changes.set(
            original.id,
            applyRevisionEdits(
              original,
              patch,
              candidates,
              requests.get(original.id)!,
              (place, edit) => ({ ...activityFromPlace(place, edit), ...placePricing(place) }),
              review[original.id].replacements,
            ),
          );
        }
      }
    }
    for (const original of selected) {
      const baseDay = baseline.days.find((d) => d.id === original.id)!;
      const prior = refinement?.conditions[original.id];
      const request = requests.get(original.id)!;
      let day = setFirstTime(changes.get(original.id) ?? original, request);
      if (request.remaining.some((clause) => costGoal.test(clause))) {
        const candidates = isDemo()
          ? (demoCandidates(trip.input.destination, true)?.candidates ?? [])
          : await places();
        const swap = lowerCostSwap(
          trip,
          day,
          request,
          candidates,
          (old, place) => ({
            ...activityFromPlace(place, { ...old, description: "", cost: null }),
            ...placePricing(place),
          }),
          review[day.id].replacements!,
        );
        if (typeof swap === "string") {
          if (
            selected.length === 1 ||
            refinement ||
            request.remaining.some((clause) => !costGoal.test(clause)) ||
            request.first ||
            request.walking
          )
            throw new RevisionConflict(swap);
          skippedCostDays.push(swap);
          review[day.id].fixed = [...request.locked];
          review[day.id].keptPlaces = [...request.keptPlaces];
          review[day.id].keepPlaces = request.keepPlaces;
          changes.set(day.id, original);
          continue;
        }
        day = swap;
      }
      if (
        request.remaining.some((clause) => coffeeGoal.test(clause)) &&
        !day.activities.some(
          (a) => a.name === "Coffee break" && !original.activities.some((old) => old.id === a.id),
        )
      )
        day = addCoffeeBreak(day);
      if (request.walking) {
        const result = await shorterWalk(
          trip,
          baseDay,
          day,
          request,
          places,
          (old, place) =>
            activityFromPlace(place, {
              ...old,
              description: "",
              cost: null,
            }),
          options.signal,
        );
        day = result.day;
        review[day.id].walking = result.walking;
        if (result.replacement) {
          const pairs = review[day.id].replacements!;
          const earlier = pairs.find((p) => p.to === result.replacement.from);
          if (earlier) earlier.to = result.replacement.to;
          else pairs.push(result.replacement);
        }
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
    }
    if (
      selected.every(
        (day) =>
          JSON.stringify(changes.get(day.id)) ===
          JSON.stringify(refinement?.days.find((d) => d.id === day.id) ?? day),
      )
    )
      throw new RevisionConflict(
        skippedCostDays.join(" ") ||
          "No change was found for the selected days. The current schedule may already meet the request.",
      );
    const proposal = itinerarySchema.parse({
      ...trip,
      days: baseline.days.map(
        (d) => changes.get(d.id) ?? refinement?.days.find((prior) => prior.id === d.id) ?? d,
      ),
    });
    const conflict = checkAppointments(baseline, proposal);
    if (conflict) throw new RevisionConflict(conflict);
    return {
      kind: "proposal",
      proposal,
      dayIds: scope,
      review,
      baseRevision: trip.revision,
      summary:
        [...summaries, ...skippedCostDays].join(" ") || "Review the edits to your selected days.",
    };
  } catch (error) {
    if (error instanceof RevisionConflict) {
      const day = dayIds.length === 1 ? trip.days.find((d) => d.id === dayIds[0]) : undefined;
      return { kind: "clarification", message: revisionProse(error.message, new Map(), day) };
    }
    throw error;
  }
}
