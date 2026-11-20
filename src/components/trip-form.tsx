"use client";
import { useState } from "react";
import { useForm, useWatch, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  ArrowRight,
  Compass,
  Sparkles,
  Check,
  ChevronDown,
  MapPin,
  CalendarDays,
  Users,
  Wallet,
  Coffee,
  Landmark,
  Trees,
} from "lucide-react";
import {
  tripInputSchema,
  currencies,
  activityCategories,
  type TripInput,
  type Itinerary,
} from "@/lib/domain/schema";
import { defaultTripInput } from "@/lib/domain/demo";
import { api, ApiError, readableError } from "@/lib/client/api";
import { useSession } from "./providers";
import { Field, Input, AppTextarea, AppSelect, Button, ErrorNotice } from "./ui";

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
  const {
    register,
    control,
    setValue,
    setError: setFieldError,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<TripInput>({
    resolver: zodResolver(tripInputSchema),
    defaultValues: defaultTripInput(),
  });
  const interests = useWatch({ control, name: "interests" });
  async function generate(input: TripInput) {
    setError("");
    try {
      const result = await api<{ itinerary: Itinerary }>("planner/generate", {
        method: "POST",
        body: input,
      });
      onGenerated(result.itinerary);
    } catch (error) {
      setError(readableError(error));
      if (error instanceof ApiError)
        Object.entries(error.fields).forEach(([key, message]) =>
          setFieldError(key as keyof TripInput, { message }, { shouldFocus: true }),
        );
    }
  }
  async function sample() {
    setSampleBusy(true);
    try {
      await generate(defaultTripInput());
    } finally {
      setSampleBusy(false);
    }
  }
  const busy = isSubmitting || sampleBusy;
  return (
    <div className="page planner-page">
      <div className="page-heading">
        <h1>Where are we going?</h1>
        <p>A few details, a little inspiration, and a trip that fits you.</p>
      </div>
      <div className="planner-grid">
        <form noValidate className="planner-form" onSubmit={handleSubmit(generate)}>
          {error ? <ErrorNotice message={error} /> : null}
          <Field
            id="destination"
            label="Destination"
            error={errors.destination?.message}
            hint={
              session.mode === "demo"
                ? "Try Lisbon, Paris, or Tokyo in the local demo."
                : "A city and country work best."
            }
          >
            <div className="input-with-icon">
              <MapPin size={19} />
              <Input
                id="destination"
                placeholder="City, country"
                autoComplete="off"
                aria-invalid={Boolean(errors.destination)}
                aria-describedby={errors.destination ? "destination-error" : "destination-hint"}
                {...register("destination")}
              />
            </div>
          </Field>
          <div className="form-grid">
            <Field id="start-date" label="Start date" error={errors.startDate?.message}>
              <Input
                id="start-date"
                type="date"
                aria-invalid={Boolean(errors.startDate)}
                aria-describedby={errors.startDate ? "start-date-error" : undefined}
                {...register("startDate")}
              />
            </Field>
            <Field id="end-date" label="End date" error={errors.endDate?.message}>
              <Input
                id="end-date"
                type="date"
                aria-invalid={Boolean(errors.endDate)}
                aria-describedby={errors.endDate ? "end-date-error" : undefined}
                {...register("endDate")}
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
            <Field id="budget" label="Budget" error={errors.budget?.message}>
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
              For the whole group
            </label>
            <label>
              <input type="radio" value="person" {...register("budgetBasis")} />
              Per person
            </label>
          </fieldset>
          <p className="field-hint budget-hint">Activities, meals, and local transport.</p>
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
          <Button type="submit" className="generate-button" busy={busy} disabled={session.loading}>
            <Sparkles size={18} />
            Build my itinerary
            <ArrowRight size={18} />
          </Button>
          {busy ? (
            <p className="generation-note" role="status">
              Finding places and making room for the things you enjoy…
            </p>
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
            <span className="map-place place-one">A slower morning</span>
            <span className="map-place place-two">Something new</span>
            <span className="map-place place-three">A little room to wander</span>
          </div>
          <div className="sample-copy">
            <h2>
              Less planning.
              <br />
              More being there.
            </h2>
            <p>Start with a day-by-day plan. Make it yours, one stop at a time.</p>
            <div className="sample-features">
              <span>
                <CalendarDays size={17} />
                Every day, in order
              </span>
              <span>
                <Users size={17} />
                Better together
              </span>
              <span>
                <Wallet size={17} />
                Your budget in view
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
