---
version: alpha
name: Voyager
description: A calm travel workbench built around a timed itinerary and its geographic route.
colors:
  primary: "#137D87"
  primaryHover: "#0D6570"
  ink: "#173042"
  muted: "#526B78"
  background: "#F5F8FA"
  surface: "#FFFFFF"
  border: "#DDE6EA"
  selected: "#E4F3F4"
  danger: "#B33535"
  warning: "#8B5C13"
  scrollbar: "#92AAB5"
typography:
  display:
    fontFamily: "Manrope Variable, system-ui, sans-serif"
  sans:
    fontFamily: "DM Sans Variable, system-ui, sans-serif"
rounded:
  DEFAULT: "0.75rem"
  sm: "0.5rem"
  lg: "1.25rem"
spacing:
  page: "2.5rem"
  section: "1.5rem"
  control: "0.75rem"
components:
  button:
    height: "2.75rem"
  input:
    height: "3rem"
  dialog:
    width: "33.75rem"
---

# Voyager design system

## Overview

Voyager is a travel workbench for a small course demo. Its primary job is to help a traveler build, inspect, and adjust a realistic daily plan. The product register is practical rather than promotional. English UI, international destinations, Gregorian dates, and destination-local schedules are the initial contract.

The signature is the shared numbered path: timeline stops and map markers use the same sea-teal circles. The map and timeline sit beside each other on desktop and stack on mobile. The approved refinement direction is calm, practical, exploratory, drawn from maps and travel notebooks. Avoid travel-booking banners, decorative metrics, photographic card grids, and dense dashboard chrome.

Runtime tokens are owned by `src/app/globals.css`; this document mirrors their named values. Change both together. Shared primitives in `src/components/ui.tsx` consume CSS variables directly. The generated primary-screen reference establishes the white/sky/teal palette, compact navigation, day tabs, timeline/map split, and bottom revision bar.

## Colors

White surfaces sit on a pale sky background. Ink carries headings and budget figures; muted text remains legible. Teal identifies primary actions, map routes, and stop numbers. Selected days use a pale teal surface and dark teal text. Revision controls use a white surface so they do not compete with the map. Warning and danger have accompanying text and icons. Focus uses the primary color with visible spacing. Forced-colors mode restores system scrollbars and focus outlines.

## Typography

Bundle Manrope for headings and DM Sans for controls and body content; never depend on a runtime font request. Use weights 400, 500, and 600: page titles and budget figures at 500, section/activity names at 600. Body text is 15–16px with comfortable line height; secondary text is 13–14px, and captions never fall below 12px. Timelines and costs use tabular numerals. Keep labels in sentence case with normal tracking; avoid italic emphasis. Fall back to system fonts for unsupported scripts.

## Layout

The app has a 76px navigation header, a 1504px outer canvas with 40px desktop gutters, and responsive page gutters. The planner is an open form with a contextual sample panel. The itinerary uses a 1.06fr/1fr split with a sticky map. At 1000px it stacks; at 760px controls wrap, with a further phone adjustment at 520px. Use a 4px spacing rhythm with 2px optical adjustments inside controls. Forms use natural document scrolling. Dialogs scroll internally within the viewport.

## Elevation & Depth

Use borders and tonal surfaces for ordinary hierarchy. Reserve shadows for dialogs, dropdowns, notifications, and floating map controls. Avoid nested raised cards.

## Shapes

Controls use 8px corners, panels 12px, and dialogs 20px. Only avatars and stop markers are circular. Icons use Lucide at a 1.5px stroke: 18px for navigation/actions and 16px for metadata. The compass brand mark and the contextual map illustration retain their larger size.

## Components

Buttons have primary, secondary, ghost, and danger variants with stable busy geometry. Inputs, selects, inline errors, dialogs, and status messages use shared primitives. Trip dates use an English calendar and `MM/DD/YYYY` entry. Native time pickers retain platform-owned popup geometry. Authored selects use Radix and match the trigger width.

Destination search uses an authored combobox with a matching-width suggestion list, keyboard selection, and clear control. New city and date fields start empty, and currency defaults to USD. The calendar disables past start dates and end dates outside the inclusive 14-day window. Budget scope is an info tooltip beside the label, also reachable by focus/tap. Generation uses a travel-route animation with actual stage labels; it never claims a numeric completion percentage. Completed days appear as provisional previews using quiet dividers, source-resolved stop names, and a bounded keyboard-scrollable list. Stop planning preserves preferences and restores submit focus. Reduced motion shows a static route.

Inputs and select triggers share `--control-height: 48px`. The shared `--ease` is `cubic-bezier(0.22, 1, 0.36, 1)` with 160ms feedback. Hover changes surface or border; focus remains visible; disabled actions cannot fire. Use an app-owned spinner for loading. Notifications are polite live regions; errors needing action remain inline. Honor reduced motion. Every drag operation also has move buttons.

A basic itinerary uses the shared notice primitive with the selected teal surface, ink/teal text and an information icon. Its persistent Basic itinerary label discloses unavailable AI planning and the need to review costs and specific requests. The notice is visible on saved and public trips; it is not a transient toast or an error state.

The first username letter, uppercased, is the only account avatar. Do not offer an image upload. Show cost estimates and unknown values plainly; zero is a known free activity, not missing data.

## Do's and Don'ts

- Do preserve the same stop number between timeline and map.
- Do keep original plans visible until proposed changes are accepted.
- Do use readable errors with a recovery action.
- Don't invent ratings, reviews, verified prices, or live routes in demo mode.
- Don't expose provider setup or implementation details in ordinary connected-mode workflows.
