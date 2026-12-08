"use client";
import { useEffect, useRef, useState } from "react";
import { useForm, useWatch, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { MapPin } from "lucide-react";
import {
  activityCategories,
  timeSchema,
  type Activity,
  type Itinerary,
  type PlaceCandidate,
} from "@/lib/domain/schema";
import { api, readableError } from "@/lib/client/api";
import { activityCostLabel, minorDigits, toMinor } from "@/lib/domain/itinerary";
import { Modal, Field, Input, AppTextarea, AppSelect, Button, ErrorNotice } from "./ui";

const schema = z
  .object({
    name: z.string().trim().min(1, "Name the activity.").max(160),
    description: z.string().max(1000),
    dayId: z.string(),
    startTime: timeSchema,
    duration: z
      .number()
      .int()
      .min(5, "Allow at least 5 minutes.")
      .max(720, "Use 12 hours or less."),
    category: z.enum(activityCategories),
    cost: z
      .string()
      .refine(
        (value) =>
          value === "" ||
          (Number.isFinite(Number(value)) && Number(value) >= 0 && Number(value) <= 1000000),
        "Enter a positive amount, zero, or leave it blank.",
      ),
    costBasis: z.enum(["person", "group"]),
    address: z.string().max(300),
    lat: z.string(),
    lng: z.string(),
  })
  .superRefine((value, context) => {
    if (!value.lat && !value.lng) return;
    if (
      !value.lat ||
      !value.lng ||
      !Number.isFinite(Number(value.lat)) ||
      !Number.isFinite(Number(value.lng)) ||
      Math.abs(Number(value.lat)) > 90 ||
      Math.abs(Number(value.lng)) > 180
    )
      context.addIssue({
        code: "custom",
        path: ["lat"],
        message: "Enter both a valid latitude and longitude, or leave both blank.",
      });
  });
type Values = z.infer<typeof schema>;
export function ActivityEditor({
  trip,
  activity,
  dayId,
  onSave,
  onClose,
  busy,
}: {
  trip: Itinerary;
  activity?: Activity;
  dayId: string;
  onSave: (activity: Activity, dayId: string) => Promise<void>;
  onClose: () => void;
  busy: boolean;
}) {
  const [error, setError] = useState("");
  const [coordinates, setCoordinates] = useState(false);
  const [resolved, setResolved] = useState<PlaceCandidate | null>(null);
  const [resolving, setResolving] = useState(false);
  const resolver = useRef<AbortController | null>(null);
  const {
    register,
    control,
    handleSubmit,
    getValues,
    setValue,
    formState: { errors, isSubmitting },
  } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: {
      name: activity?.name ?? "",
      description: activity?.description ?? "",
      dayId,
      startTime: activity?.startTime ?? "16:00",
      duration: activity?.duration ?? 60,
      category: activity?.category ?? "other",
      cost:
        activity?.cost === null || activity?.cost === undefined
          ? ""
          : String(activity.cost / 10 ** minorDigits(trip.input.currency)),
      costBasis: activity?.costBasis ?? "person",
      address: activity?.address ?? trip.input.destination,
      lat: activity?.location ? String(activity.location.lat) : "",
      lng: activity?.location ? String(activity.location.lng) : "",
    },
  });
  const enteredCost = useWatch({ control, name: "cost" });
  const reportedRange = resolved?.costRange ?? (!resolved ? activity?.costRange : null);
  const keepReportedPrice = Boolean(reportedRange && enteredCost === "");
  useEffect(() => () => resolver.current?.abort(), []);
  function clearLocation() {
    resolver.current?.abort();
    setResolving(false);
    setResolved(null);
    setValue("lat", "");
    setValue("lng", "");
  }
  async function locate() {
    const values = getValues();
    if (values.name.trim().length < 2 || values.address.trim().length < 2) {
      setError("Enter an activity name and address first.");
      return;
    }
    resolver.current?.abort();
    const controller = new AbortController();
    resolver.current = controller;
    setResolving(true);
    setError("");
    try {
      const result = await api<{ candidate: PlaceCandidate }>("places/resolve", {
        method: "POST",
        body: { name: values.name, address: values.address, destination: trip.input.destination },
        signal: controller.signal,
      });
      if (
        getValues().name !== values.name ||
        getValues().address !== values.address ||
        controller.signal.aborted
      )
        return;
      setResolved(result.candidate);
      setValue("name", result.candidate.name);
      setValue("address", result.candidate.address);
      setValue("lat", String(result.candidate.location!.lat));
      setValue("lng", String(result.candidate.location!.lng));
    } catch (error) {
      if (!controller.signal.aborted) setError(readableError(error));
    } finally {
      if (!controller.signal.aborted) setResolving(false);
    }
  }
  async function submit(values: Values) {
    setError("");
    const cost = values.cost === "" ? null : toMinor(Number(values.cost), trip.input.currency);
    const coords =
      values.lat && values.lng ? { lat: Number(values.lat), lng: Number(values.lng) } : null;
    const unchangedCoordinates =
      activity?.location &&
      coords &&
      activity.location.lat === coords.lat &&
      activity.location.lng === coords.lng;
    const identityChanged = Boolean(
      activity &&
      (values.name !== activity.name ||
        values.address !== activity.address ||
        Boolean(activity.location) !== Boolean(coords) ||
        (activity.location && coords && !unchangedCoordinates)),
    );
    const location =
      resolved?.location ?? (identityChanged && unchangedCoordinates ? null : coords);
    const sameRecommendation =
      activity &&
      !identityChanged &&
      values.category === activity.category &&
      (!resolved || resolved.id === activity.placeId);
    const updated: Activity = {
      id: activity?.id ?? crypto.randomUUID(),
      ...(activity?.keepPlaceAndTime && { keepPlaceAndTime: true }),
      name: values.name,
      description: values.description,
      category: values.category,
      startTime: values.startTime,
      duration: values.duration,
      cost,
      costRange: cost === null && !identityChanged ? (activity?.costRange ?? null) : null,
      priceLevel: identityChanged ? null : (activity?.priceLevel ?? null),
      costBasis: values.costBasis,
      costStatus:
        cost === null
          ? "unknown"
          : activity && cost === activity.cost && values.costBasis === activity.costBasis
            ? activity.costStatus
            : "user",
      address: values.address,
      location,
      placeId: identityChanged ? null : (activity?.placeId ?? null),
      googlePlaceId: identityChanged ? null : (activity?.googlePlaceId ?? null),
      openingHours: identityChanged ? null : (activity?.openingHours ?? null),
      hours: identityChanged ? null : (activity?.hours ?? null),
      sources:
        identityChanged || !activity
          ? [{ provider: "user", id: "manual", url: null, retrievedAt: new Date().toISOString() }]
          : activity.sources,
      ...(sameRecommendation && activity.priceEstimate
        ? { priceEstimate: activity.priceEstimate }
        : {}),
      ...(activity &&
      !identityChanged &&
      (!resolved || resolved.id === activity.placeId) &&
      (!activity.officialTicket?.freeVisit ||
        (values.category === activity.category && values.description === activity.description)) &&
      activity.officialTicket?.visitDate === trip.days.find((day) => day.id === values.dayId)?.date
        ? { officialTicket: activity.officialTicket }
        : {}),
      ...(sameRecommendation && activity.alternatives
        ? { alternatives: activity.alternatives }
        : {}),
    };
    if (resolved) {
      updated.placeId = resolved.id;
      updated.googlePlaceId = resolved.googlePlaceId ?? null;
      updated.name = resolved.name;
      updated.address = resolved.address;
      updated.hours = resolved.hours;
      updated.openingHours = resolved.openingHours;
      updated.sources = [resolved.source];
      if (cost === null) {
        updated.costRange = resolved.costRange ?? null;
        updated.priceLevel = resolved.priceLevel ?? null;
        updated.costBasis = "person";
        updated.cost = !resolved.costRange && resolved.priceLevel === "PRICE_LEVEL_FREE" ? 0 : null;
        updated.costStatus = updated.costRange || updated.cost === 0 ? "source" : "unknown";
      }
    }
    if (updated.costRange) {
      updated.costBasis = resolved ? "person" : (activity?.costBasis ?? "person");
      updated.costStatus = "source";
    }
    if (
      !resolved &&
      identityChanged &&
      activity?.costStatus === "source" &&
      cost === activity.cost
    ) {
      updated.cost = null;
      updated.costStatus = "unknown";
    }
    try {
      await onSave(updated, values.dayId);
      onClose();
    } catch (error) {
      setError(error instanceof Error ? error.message : "Couldn't save this activity. Try again.");
    }
  }
  return (
    <Modal
      title={activity ? "Edit activity" : "Add a little something"}
      onClose={onClose}
      busy={busy || isSubmitting}
    >
      <form noValidate className="stack" onSubmit={handleSubmit(submit)}>
        {error ? <ErrorNotice message={error} /> : null}
        <Field id="activity-name" label="Activity name" error={errors.name?.message}>
          <Input
            id="activity-name"
            autoFocus
            aria-invalid={Boolean(errors.name)}
            aria-describedby={errors.name ? "activity-name-error" : undefined}
            {...register("name", { onChange: clearLocation })}
          />
        </Field>
        <div className="form-grid">
          <Field id="activity-day" label="Day">
            <Controller
              control={control}
              name="dayId"
              render={({ field }) => (
                <AppSelect
                  id="activity-day"
                  label="Travel day"
                  value={field.value}
                  onChange={field.onChange}
                  options={trip.days.map((day, index) => ({
                    value: day.id,
                    label: `Day ${index + 1} · ${day.title}`,
                  }))}
                />
              )}
            />
          </Field>
          <Field id="activity-category" label="Category">
            <Controller
              control={control}
              name="category"
              render={({ field }) => (
                <AppSelect
                  id="activity-category"
                  label="Category"
                  value={field.value}
                  onChange={field.onChange}
                  options={activityCategories.map((category) => ({
                    value: category,
                    label: category[0].toUpperCase() + category.slice(1),
                  }))}
                />
              )}
            />
          </Field>
        </div>
        <div className="form-grid">
          <Field id="activity-time" label="Start time" error={errors.startTime?.message}>
            <Input
              id="activity-time"
              type="time"
              aria-invalid={Boolean(errors.startTime)}
              aria-describedby={errors.startTime ? "activity-time-error" : undefined}
              {...register("startTime")}
            />
          </Field>
          <Field
            id="activity-duration"
            label="Duration (minutes)"
            error={errors.duration?.message}
            hint="Planned visit time; adjust to your pace."
          >
            <Input
              id="activity-duration"
              type="number"
              min={5}
              max={720}
              aria-invalid={Boolean(errors.duration)}
              aria-describedby={errors.duration ? "activity-duration-error" : undefined}
              {...register("duration", { valueAsNumber: true })}
            />
          </Field>
        </div>
        <div className="form-grid">
          <Field
            id="activity-cost"
            label={`Cost (${trip.input.currency})`}
            error={errors.cost?.message}
            hint={
              reportedRange
                ? "Leave blank to keep the reported range, or enter a fixed cost to replace it."
                : "Enter a known ticket price or estimate. Leave blank if unavailable."
            }
          >
            <Input
              id="activity-cost"
              type="number"
              min={0}
              step="any"
              aria-invalid={Boolean(errors.cost)}
              aria-describedby={errors.cost ? "activity-cost-error" : "activity-cost-hint"}
              {...register("cost")}
            />
          </Field>
          <Field id="activity-basis" label="Cost applies to">
            <Controller
              control={control}
              name="costBasis"
              render={({ field }) => (
                <AppSelect
                  id="activity-basis"
                  label="Cost applies to"
                  value={field.value}
                  onChange={field.onChange}
                  disabled={keepReportedPrice}
                  options={[
                    { value: "person", label: "Per person" },
                    { value: "group", label: "Whole group" },
                  ]}
                />
              )}
            />
          </Field>
        </div>
        {reportedRange ? (
          <p className="field-hint">
            Reported price:{" "}
            {activityCostLabel(
              {
                cost: null,
                costRange: reportedRange,
                costBasis: "person",
                costStatus: "source",
              },
              trip.input.travelers,
              trip.input.currency,
            )}
          </p>
        ) : null}
        <Field id="activity-description" label="Description" error={errors.description?.message}>
          <AppTextarea id="activity-description" rows={3} {...register("description")} />
        </Field>
        <Field id="activity-address" label="Location or address" error={errors.address?.message}>
          <Input id="activity-address" {...register("address", { onChange: clearLocation })} />
        </Field>
        <div className="location-actions">
          <Button
            variant="secondary"
            onClick={() => void locate()}
            busy={resolving}
            disabled={busy}
          >
            <MapPin size={15} />
            Find location
          </Button>
          {resolved ? (
            <span className="field-hint" role="status">
              Location found. Check the address before saving.
            </span>
          ) : null}
        </div>
        <button
          className="text-button inline-icon"
          type="button"
          aria-expanded={coordinates}
          onClick={() => setCoordinates(!coordinates)}
        >
          <MapPin size={15} />
          {coordinates ? "Hide map coordinates" : "Set map coordinates"}
        </button>
        {coordinates ? (
          <div className="form-grid">
            <Field id="activity-lat" label="Latitude" error={errors.lat?.message}>
              <Input id="activity-lat" type="number" step="any" {...register("lat")} />
            </Field>
            <Field id="activity-lng" label="Longitude">
              <Input id="activity-lng" type="number" step="any" {...register("lng")} />
            </Field>
          </div>
        ) : null}
        <div className="dialog-actions">
          <Button variant="secondary" onClick={onClose} disabled={busy || isSubmitting}>
            Cancel
          </Button>
          <Button type="submit" busy={busy || isSubmitting}>
            Save activity
          </Button>
        </div>
      </form>
    </Modal>
  );
}
