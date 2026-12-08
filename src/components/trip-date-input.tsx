"use client";

import { useState, type ComponentProps } from "react";
import * as Popover from "@radix-ui/react-popover";
import { CalendarDays } from "lucide-react";
import { DayPicker } from "react-day-picker";
import { enUS } from "react-day-picker/locale";
import "react-day-picker/style.css";
import { dateSchema } from "@/lib/domain/schema";
import { localToday } from "@/lib/domain/planning";
import { Input } from "./ui";

function toIsoDate(value: string) {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value.trim());
  if (!match) return value.trim();
  const [, month, day, year] = match;
  const iso = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  return dateSchema.safeParse(iso).success ? iso : value.trim();
}

function inputDate(value: string) {
  if (!dateSchema.safeParse(value).success) return value;
  const [year, month, day] = value.split("-");
  return `${month}/${day}/${year}`;
}

function calendarDate(iso: string) {
  return new Date(`${iso}T12:00:00`);
}

type TripDateInputProps = Pick<
  ComponentProps<typeof Input>,
  "id" | "name" | "onBlur" | "disabled" | "aria-invalid" | "aria-describedby"
> & {
  label: string;
  value: string;
  minDate: string;
  maxDate?: string;
  inputRef: (element: HTMLInputElement | null) => void;
  onValueChange: (value: string) => void;
};

export function TripDateInput({
  label,
  value,
  minDate,
  maxDate,
  inputRef,
  onValueChange,
  onBlur,
  ...props
}: TripDateInputProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const selected =
    dateSchema.safeParse(value).success && value >= minDate && (!maxDate || value <= maxDate)
      ? calendarDate(value)
      : undefined;
  const first = calendarDate(minDate);
  const last = maxDate ? calendarDate(maxDate) : undefined;

  return (
    <div className="trip-date-field">
      <Input
        {...props}
        ref={inputRef}
        placeholder="MM/DD/YYYY"
        autoComplete="off"
        spellCheck={false}
        maxLength={10}
        value={draft ?? inputDate(value)}
        onChange={(event) => {
          const entered = event.target.value;
          setDraft(entered);
          onValueChange(toIsoDate(entered));
        }}
        onBlur={(event) => {
          setDraft(null);
          onBlur?.(event);
        }}
      />
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger asChild>
          <button
            className="icon-button trip-date-trigger"
            type="button"
            aria-label={`Choose ${label.toLowerCase()}`}
            disabled={props.disabled}
          >
            <CalendarDays size={18} aria-hidden="true" />
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            className="trip-date-popover"
            aria-label={`Choose ${label.toLowerCase()}`}
            side="bottom"
            align="end"
            sideOffset={10}
            collisionPadding={12}
            hideWhenDetached
          >
            <DayPicker
              className="trip-calendar"
              locale={enUS}
              mode="single"
              required
              autoFocus
              selected={selected}
              defaultMonth={selected ?? first}
              startMonth={first}
              endMonth={last}
              disabled={last ? [{ before: first }, { after: last }] : { before: first }}
              onSelect={(day) => {
                if (!day) return;
                onValueChange(localToday(day));
                setDraft(null);
                setOpen(false);
              }}
            />
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
