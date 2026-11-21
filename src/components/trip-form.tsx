"use client";
import { useEffect, useRef, useState } from "react";
import { useForm, useWatch, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  ArrowRight,
  Compass,
  Check,
  ChevronDown,
  CalendarDays,
  Users,
  Wallet,
  Coffee,
  Landmark,
  Trees,
} from "lucide-react";
import {
  dateSchema,
  currencies,
  activityCategories,
  type TripInput,
  type Itinerary,
  tripDates,
} from "@/lib/domain/schema";
import { defaultTripInput } from "@/lib/domain/demo";
import { api, ApiError, readableError } from "@/lib/client/api";
import { useSession } from "./providers";
import { Field, Input, AppTextarea, AppSelect, Button, ErrorNotice, InfoTip } from "./ui";
import {
  dateAfter,
  localToday,
  planningInputSchema,
  type PlanningStage,
  type PlanningPreview,
  planningClientTimeout,
} from "@/lib/domain/planning";
import { DestinationSearch } from "./destination-search";
import { GenerationProgress } from "./generation-progress";

const labels = {
  sightseeing: "Sightseeing",
  museum: "Museums & art",
  food: "Food & cafés",
  nature: "Nature",
  shopping: "Shopping",
  culture: "History & culture",
  other: "Something else",
};
export function TripForm({ onGenerated }: { onGenerated: (trip: Itinerary) => void }) {
  const session = useSession();
  const [error, setError] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [sampleBusy, setSampleBusy] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [today, setToday] = useState(localToday);
  const [stage, setStage] = useState<PlanningStage>("finding_places");
  const [planningDestination, setPlanningDestination] = useState("");
  const [previewDays, setPreviewDays] = useState<PlanningPreview[]>([]);
  const [planningDayCount, setPlanningDayCount] = useState(0);
  const cancelled = useRef(false);
  const request = useRef<AbortController | null>(null);
  const form = useRef<HTMLFormElement | null>(null);
  useEffect(() => {
    const update = () => setToday(localToday());
    const timer = setInterval(update, 60000);
    window.addEventListener("focus", update);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", update);
      request.current?.abort();
    };
  }, []);
  const {
    register,
    control,
    setValue,
    setError: setFieldError,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<TripInput>({
    resolver: zodResolver(planningInputSchema(today)),
    defaultValues: { ...defaultTripInput(), destination: "", startDate: "", endDate: "" },
  });
  const interests = useWatch({ control, name: "interests" });
  const startDate = useWatch({ control, name: "startDate" });
  const endDate = useWatch({ control, name: "endDate" });
  const validStart = dateSchema.safeParse(startDate).success && startDate >= today;
  const lastDate = validStart ? dateAfter(startDate, 13) : undefined;
  const startField = register("startDate");
  function changeStart(date: string) {
    setValue("startDate", date, { shouldDirty: true, shouldValidate: Boolean(errors.startDate) });
    if (
      !dateSchema.safeParse(date).success ||
      date < today ||
      (endDate && (endDate < date || endDate > dateAfter(date, 13)))
    )
      setValue("endDate", "");
  }
  async function generate(input: TripInput) {
    if (request.current) return;
    setError("");
    setGenerating(true);
    setStage("finding_places");
    setPlanningDestination(input.destination);
    setPlanningDayCount(tripDates(input.startDate, input.endDate).length);
    setPreviewDays([]);
    const controller = new AbortController();
    request.current = controller;
    try {
      const result = await api<{ itinerary: Itinerary }>("planner/generate", {
        method: "POST",
        body: input,
        signal: controller.signal,
        onProgress: setStage,
        onPreview: setPreviewDays,
        timeout: planningClientTimeout,
      });
      onGenerated(result.itinerary);
    } catch (error) {
      if (controller.signal.aborted) return;
      setError(readableError(error));
      if (error instanceof ApiError)
        Object.entries(error.fields).forEach(([key, message]) =>
          setFieldError(key as keyof TripInput, { message }, { shouldFocus: true }),
        );
    } finally {
      if (request.current === controller) request.current = null;
      setGenerating(false);
    }
  }
  async function sample() {
    setSampleBusy(true);
    try {
      const start = dateAfter(localToday(), 7);
      await generate({ ...defaultTripInput(), startDate: start, endDate: dateAfter(start, 2) });
    } finally {
      setSampleBusy(false);
    }
  }
  const busy = generating || sampleBusy;
  useEffect(() => {
    if (busy) {
      form.current?.scrollIntoView({ block: "start" });
      form.current
        ?.querySelector<HTMLButtonElement>(".generation-cancel")
        ?.focus({ preventScroll: true });
    } else if (cancelled.current && !isSubmitting) {
      cancelled.current = false;
      form.current?.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus();
    }
  }, [busy, isSubmitting]);
  return (
    <div className="page planner-page">
      <div className="page-heading">
        <h1>Where are we going?</h1>
      </div>
      <div className="planner-grid">
        <form ref={form} noValidate className="planner-form" onSubmit={handleSubmit(generate)}>
          {error ? <ErrorNotice message={error} /> : null}
          <fieldset className="planner-fields" disabled={busy} aria-hidden={busy || undefined}>
            <Field id="destination" label="Destination" error={errors.destination?.message}>
              <Controller
                control={control}
                name="destination"
                render={({ field }) => (
                  <DestinationSearch
                    value={field.value}
                    onChange={field.onChange}
                    onBlur={field.onBlur}
                    inputRef={field.ref}
                    invalid={Boolean(errors.destination)}
                  />
                )}
              />
            </Field>
            <div className="form-grid">
              <Field id="start-date" label="Start date" error={errors.startDate?.message}>
                <Input
                  id="start-date"
                  type="date"
                  min={today}
                  placeholder="MM/DD/YYYY"
                  aria-invalid={Boolean(errors.startDate)}
                  aria-describedby={errors.startDate ? "start-date-error" : undefined}
                  {...startField}
                  onInput={(event) => changeStart(event.currentTarget.value)}
                  onChange={(event) => changeStart(event.currentTarget.value)}
                />
              </Field>
              <Field id="end-date" label="End date" error={errors.endDate?.message}>
                <Input
                  id="end-date"
                  type="date"
                  min={validStart ? startDate : today}
                  max={lastDate}
                  disabled={!validStart}
                  placeholder="MM/DD/YYYY"
                  aria-invalid={Boolean(errors.endDate)}
                  aria-describedby={errors.endDate ? "end-date-error" : undefined}
                  {...register("endDate")}
                  onInput={(event) =>
                    setValue("endDate", event.currentTarget.value, {
                      shouldDirty: true,
                      shouldValidate: Boolean(errors.endDate),
                    })
                  }
                />
              </Field>
            </div>
            <div className="form-grid budget-fields">
              <Field id="travelers" label="Travelers" error={errors.travelers?.message}>
                <Input
                  id="travelers"
                  type="number"
                  min={1}
                  max={50}
                  inputMode="numeric"
                  aria-invalid={Boolean(errors.travelers)}
                  aria-describedby={errors.travelers ? "travelers-error" : undefined}
                  {...register("travelers", { valueAsNumber: true })}
                />
              </Field>
              <Field
                id="budget"
                label="Budget"
                error={errors.budget?.message}
                labelAccessory={
                  <InfoTip label="What does the budget include?">
                    Activities, meals, and local transport
                  </InfoTip>
                }
              >
                <Input
                  id="budget"
                  type="number"
                  min={1}
                  step="any"
                  inputMode="decimal"
                  aria-invalid={Boolean(errors.budget)}
                  aria-describedby={errors.budget ? "budget-error" : undefined}
                  {...register("budget", { valueAsNumber: true })}
                />
              </Field>
              <Field id="currency" label="Currency">
                <Controller
                  control={control}
                  name="currency"
                  render={({ field }) => (
                    <AppSelect
                      id="currency"
                      label="Currency"
                      value={field.value}
                      onChange={field.onChange}
                      options={currencies.map((currency) => ({ value: currency, label: currency }))}
                    />
                  )}
                />
              </Field>
            </div>
            <fieldset className="budget-basis">
              <legend className="sr-only">Budget applies to</legend>
              <label>
                <input type="radio" value="group" {...register("budgetBasis")} />
                Whole group
              </label>
              <label>
                <input type="radio" value="person" {...register("budgetBasis")} />
                Per person
              </label>
            </fieldset>
            <fieldset className="interest-section">
              <legend>What do you enjoy?</legend>
              <div className="interest-options">
                {activityCategories
                  .filter((category) => category !== "other")
                  .map((category) => (
                    <button
                      type="button"
                      key={category}
                      className={`interest-chip ${interests.includes(category) ? "selected" : ""}`}
                      aria-pressed={interests.includes(category)}
                      onClick={() =>
                        setValue(
                          "interests",
                          interests.includes(category)
                            ? interests.filter((item) => item !== category)
                            : [...interests, category],
                        )
                      }
                    >
                      {interests.includes(category) ? <Check size={15} /> : null}
                      {labels[category]}
                    </button>
                  ))}
              </div>
            </fieldset>
            <div className="form-grid">
              <Field id="pace" label="Your pace">
                <Controller
                  control={control}
                  name="pace"
                  render={({ field }) => (
                    <AppSelect
                      id="pace"
                      label="Travel pace"
                      value={field.value}
                      onChange={field.onChange}
                      options={[
                        { value: "relaxed", label: "Relaxed · room to wander" },
                        { value: "moderate", label: "Moderate · a little of everything" },
                        { value: "intensive", label: "Intensive · make the most of it" },
                      ]}
                    />
                  )}
                />
              </Field>
              <Field id="transport" label="Getting around">
                <Controller
                  control={control}
                  name="transport"
                  render={({ field }) => (
                    <AppSelect
                      id="transport"
                      label="Transportation"
                      value={field.value}
                      onChange={field.onChange}
                      options={[
                        { value: "walk", label: "On foot" },
                        { value: "transit", label: "Public transport" },
                        { value: "drive", label: "By car" },
                        { value: "bicycle", label: "By bicycle" },
                      ]}
                    />
                  )}
                />
              </Field>
            </div>
            <button
              type="button"
              className="preferences-toggle"
              aria-expanded={advanced}
              aria-controls="more-preferences"
              onClick={() => setAdvanced(!advanced)}
            >
              A few more preferences <span>Optional</span>
              <ChevronDown size={17} className={advanced ? "rotated" : ""} />
            </button>
            {advanced ? (
              <div id="more-preferences" className="stack preference-fields">
                <Field
                  id="dietary"
                  label="Food & dietary preferences"
                  error={errors.dietary?.message}
                >
                  <Input
                    id="dietary"
                    placeholder="Vegetarian, no shellfish…"
                    {...register("dietary")}
                  />
                </Field>
                <Field
                  id="accessibility"
                  label="Accessibility & mobility"
                  error={errors.accessibility?.message}
                >
                  <Input
                    id="accessibility"
                    placeholder="Step-free access, shorter walks…"
                    {...register("accessibility")}
                  />
                </Field>
                <Field id="notes" label="Anything else?" error={errors.notes?.message}>
                  <AppTextarea
                    id="notes"
                    rows={3}
                    placeholder="A place you don't want to miss, a special occasion…"
                    {...register("notes")}
                  />
                </Field>
              </div>
            ) : null}
            <Button
              type="submit"
              className="generate-button"
              busy={busy}
              disabled={session.loading || isSubmitting}
            >
              Build my itinerary
              <ArrowRight size={18} />
            </Button>
          </fieldset>
          {busy ? (
            <div className="generation-cover">
              <GenerationProgress
                stage={stage}
                destination={planningDestination}
                previews={previewDays}
                dayCount={planningDayCount}
                onCancel={() => {
                  cancelled.current = true;
                  request.current?.abort();
                }}
              />
            </div>
          ) : null}
        </form>
        <aside className="planner-aside">
          <div className="sample-illustration" aria-hidden="true">
            <div className="travel-grid" />
            <div className="route-line" />
            <div className="sample-pin pin-one">
              <Coffee size={21} />
            </div>
            <div className="sample-pin pin-two">
              <Landmark size={24} />
            </div>
            <div className="sample-pin pin-three">
              <Trees size={23} />
            </div>
            <div className="sample-compass">
              <Compass size={40} strokeWidth={1.2} />
            </div>
            <span className="map-place place-one">Coffee stop</span>
            <span className="map-place place-two">Museum visit</span>
            <span className="map-place place-three">Time outdoors</span>
          </div>
          <div className="sample-copy">
            <h2>
              Your trip,
              <br />
              one day at a time
            </h2>
            <p>Start with a day-by-day plan. Make it yours, one stop at a time.</p>
            <div className="sample-features">
              <span>
                <CalendarDays size={17} />
                Day-by-day schedules
              </span>
              <span>
                <Users size={17} />
                Shared trip editing
              </span>
              <span>
                <Wallet size={17} />
                Group budget estimates
              </span>
            </div>
            {session.mode === "demo" ? (
              <Button
                variant="secondary"
                onClick={() => void sample()}
                busy={sampleBusy}
                disabled={isSubmitting}
              >
                Explore a sample trip
                <ArrowRight size={17} />
              </Button>
            ) : null}
          </div>
        </aside>
      </div>
    </div>
  );
}
