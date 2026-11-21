# Voyager UI refinement

Approved direction, November 20, 2026: a personal itinerary workbench that feels calm, practical, and exploratory. Its world is maps and travel notebooks. The map and daily schedule carry the detail; matching numbered stops remain its signature.

This was a focused polish of the existing app. Features, section order, teal palette, DM Sans/Manrope families, and timeline/map structure are preserved. The local illustrative map remains explicitly labeled. No generated image, new dependency, or external service connection was needed.

## Audit and changes

| Pass    | Finding                                                        | Change                                                                                                                                                   |
| ------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Spacing | Inconsistent gaps and control geometry                         | Regularized repeated gaps, row padding, and dialog spacing; inputs/selects share a 48px minimum height                                                   |
| Color   | Budget figures and a tinted revision bar competed with the map | Ink budget figures, white revision surface, and a pale selected-day state; teal remains on routes, stop numbers, and primary actions                     |
| Icons   | Sparkle decoration implied a generic AI treatment              | Removed it from generation and revision controls; alternative search uses a refresh icon; action/metadata icons share 18px/16px sizes and a 1.5px stroke |
| Copy    | Vague revision and preview headings                            | “Adjust your itinerary,” “Review itinerary changes,” and factual schedule/collaboration/budget labels                                                    |
| Type    | Heavy headings, tracked capitals, and very small metadata      | Weights 400–600, sentence-case labels, normal tracking, and a 12px minimum caption size, including phone layouts                                         |
| Layout  | Existing structure suited the work                             | Preserved the split workbench, section order, and responsive stack; adjusted only internal alignment                                                     |
| Details | Mixed small radii, tinted shadows, and uneven target sizes     | Consistent control corners, neutral floating shadows, 32px activity icon controls, and tabular figures                                                   |
| Visuals | The product already had a relevant visual moment               | Retained the map, route, and stop-number system; no image prompt was written                                                                             |
| Motion  | Marker hover enlarged the symbol                               | Replaced enlargement with a color change; feedback uses one easing curve and 160ms duration; reduced motion remains supported                            |

`src/app/globals.css` remains the canonical runtime style owner. `DESIGN.md` mirrors the control-height and motion tokens and records the approved hierarchy. Shared controls and sibling account/saved-trip/dialog screens inherit the system changes.

## Verification

- All 45 unit/API/provider tests and all 11 Chromium browser tests passed.
- TypeScript, ESLint, formatting, production build, and the strict premium UI audit passed.
- Browser/IAB inspection covered the planner and itinerary at 1440px, the itinerary at 390px, and an open map-mode selector. The selector and its popup both measured 116px wide. Phone category and metadata text measured 12px with no horizontal page overflow.
- Automated Axe checks passed on planner and desktop/phone itinerary states. Existing keyboard focus, manual editing, revision previews, collaboration, and save/conflict recovery checks passed.
- Before/after screenshots were compared for typography, copy, spacing/alignment, accent hierarchy, layout, and preserved map treatment. No material unintended mismatch remained in those inspected states.

Screenshot artifacts are under `/Users/benjamin/.codex/visualizations/2026/11/19/01a1f2fb-b32c-7732-af8e-397188912fc1/`: `voyager-unslop-before.jpg`, `voyager-planner-polished.jpg`, `voyager-itinerary-polished.jpg`, and `voyager-mobile-polished.jpg`.

Live provider behavior was outside this visual change and remains untested without credentials.

Method informed by **unslop**, by Damir Sokolovsky ([@heydamir](https://x.com/heydamir)), licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
