"use client";
import { useEffect, useId, useRef, useState } from "react";
import { MapPin, X } from "lucide-react";
import { type CitySuggestion } from "@/lib/domain/planning";
import { api } from "@/lib/client/api";
import { Input, Spinner } from "./ui";

export function DestinationSearch({
  value,
  onChange,
  onBlur,
  inputRef,
  invalid,
}: {
  value: string;
  onChange: (value: string) => void;
  onBlur: () => void;
  inputRef: (node: HTMLInputElement | null) => void;
  invalid: boolean;
}) {
  const listId = useId();
  const input = useRef<HTMLInputElement | null>(null);
  const selected = useRef("");
  const cache = useRef(new Map<string, CitySuggestion[]>());
  const [focused, setFocused] = useState(false);
  const [composing, setComposing] = useState(false);
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<CitySuggestion[]>([]);
  const [active, setActive] = useState(-1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const query = value.trim();
    if (!focused || composing || query.length < 2 || query === selected.current) {
      setOpen(false);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    let current = true;
    setItems([]);
    setActive(-1);
    setError("");
    setLoading(true);
    setOpen(true);
    const timer = setTimeout(() => {
      const hit = cache.current.get(query.toLowerCase());
      const result = hit
        ? Promise.resolve({ suggestions: hit })
        : api<{ suggestions: CitySuggestion[] }>(`destinations?q=${encodeURIComponent(query)}`, {
            signal: controller.signal,
            timeout: 10000,
          });
      void result
        .then(({ suggestions }) => {
          if (!current) return;
          if (cache.current.size >= 50) cache.current.delete(cache.current.keys().next().value!);
          if (!suggestions.some((city) => city.provider === "google"))
            cache.current.set(query.toLowerCase(), suggestions);
          setItems(suggestions);
        })
        .catch(() => {
          if (current)
            setError("Suggestions are unavailable. You can still enter a city and country.");
        })
        .finally(() => {
          if (current) setLoading(false);
        });
    }, 300);
    return () => {
      current = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [value, focused, composing]);
  function choose(city: CitySuggestion) {
    selected.current = city.label;
    onChange(city.label);
    setOpen(false);
    setActive(-1);
    input.current?.focus();
  }
  return (
    <div
      className="city-search"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setFocused(false);
          setOpen(false);
          onBlur();
        }
      }}
    >
      <div className="input-with-icon">
        <MapPin size={18} />
        <Input
          id="destination"
          ref={(node) => {
            input.current = node;
            inputRef(node);
          }}
          value={value}
          placeholder="City, country"
          autoComplete="off"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
          aria-invalid={invalid}
          aria-describedby={invalid ? "destination-error" : undefined}
          onFocus={() => setFocused(true)}
          onChange={(event) => {
            selected.current = "";
            onChange(event.target.value);
          }}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setOpen(false);
            } else if (["ArrowDown", "ArrowUp"].includes(event.key) && items.length) {
              event.preventDefault();
              setOpen(true);
              setActive((old) =>
                old < 0
                  ? event.key === "ArrowDown"
                    ? 0
                    : items.length - 1
                  : (old + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length,
              );
            } else if ((event.key === "Home" || event.key === "End") && open && items.length) {
              event.preventDefault();
              setActive(event.key === "Home" ? 0 : items.length - 1);
            } else if (event.key === "Enter" && open && active >= 0 && items[active]) {
              event.preventDefault();
              choose(items[active]);
            } else if (event.key === "Tab") setOpen(false);
          }}
        />
        {value ? (
          <button
            type="button"
            className="icon-button city-clear"
            aria-label="Clear destination"
            onClick={() => {
              selected.current = "";
              onChange("");
              setOpen(false);
              input.current?.focus();
            }}
          >
            <X size={16} />
          </button>
        ) : null}
      </div>
      {open ? (
        <div className="city-popup">
          <ul id={listId} role="listbox" aria-label="City suggestions">
            {items.map((city, index) => (
              <li
                role="option"
                aria-selected={index === active}
                id={`${listId}-${index}`}
                key={city.id}
                onPointerMove={() => setActive(index)}
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => choose(city)}
              >
                <MapPin size={16} />
                <span>{city.label}</span>
              </li>
            ))}
          </ul>
          {items.some((city) => city.provider === "google") ? (
            <p className="google-attribution" translate="no">
              Google Maps
            </p>
          ) : null}
          {!items.length ? (
            <div className="city-search-status" role="status">
              {loading ? (
                <>
                  <Spinner label="Searching cities" />
                  Searching cities…
                </>
              ) : (
                error || "No matching cities. Try a longer name or include a country."
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
