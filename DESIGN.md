# Threebot web UI

Use [tokens.css](web/src/styles/tokens.css) for palette values and shared roles.
The [Grok Bot skin](web/src/styles/theme-grokbot.css) adds Sand styling.
These rules guide new UI and changes to existing components.

## Choose a surface

| Level | Token | Use |
| --- | --- | --- |
| 1 | `--bg-sidebar` | Navigation and bot list |
| 2 | `--bg-app` / `--bg-chat` | Workspace and conversation canvas |
| 3 | `--bg-card` | A single grouped item on the canvas. May be translucent. |
| 4 | `--bg-card-inner` | An inset control or field within a group |
| 5 | `--bg-elevated` | Raised panels, dialogs, menus and popovers. Always opaque. |

Levels describe roles. Adjacent levels can share a color. Use spacing and
`--border-strong` hairlines to separate groups. Avoid 50%+ opacity wireframe
borders around cards and inputs. Where a boundary identifies a control,
check its contrast separately.

## Type and status

Use `--font-sans` for UI and `--font-mono` for code. Follow the user's chat
size setting. Use these reference sizes in CSS pixels for new layouts.

| Role | Size / line height | Weight |
| --- | --- | --- |
| Dialog title | 18–20 / 24 | 600 |
| Chat body | 15 / 23 | 400 |
| Row or card label | 14 / 20 | 500 |
| Metadata | 12 / 16 | 400 |

Use `font-variant-numeric: tabular-nums` for counters, timers and metrics.
Keep body text in `--fg` and primary actions in `--pill-fg` on `--pill`.

Pair every status with a label. Use `--attention` for Needs you, `--accent`
for Working, `--danger` for Failed, `--success` for Completed and `--fg-muted`
for Idle. Check the final composited colors in both modes of each palette.
Require WCAG contrast of at least **4.5:1 for text** and **3:1 for meaningful
UI indicators and focus rings** against adjacent colors. When a status color
falls short, keep the label in primary ink and use the tint decoratively. Set error
copy in `--danger-text`, not `--danger`, which is too light for small text.

## Interaction

- Give controls at least 36 × 36 px on desktop and 44 × 44 px under
  `(pointer: coarse)`. Expand the hit area around small icons.
- Show hover, pressed and disabled states. Give `:focus-visible` a clear
  offset ring, or an inset ring where a scrolling container would clip it.
- Under `(prefers-reduced-motion: reduce)`, remove nonessential movement.
  Keep progress and state changes readable without animation.

## Component contracts

- **Requests** use one card. Group the question, options and actions with
  space and dividers. Avoid nested boxes around each section.
- **Menus and popovers** use `--bg-elevated` at full opacity. Open over dense
  text to check that nothing underneath shows through.
- **File previews** open in a sheet, or beside the chat when there is room.
  Only one of preview, Details and Computer sits beside the chat at a time.
  A changed page waits for a click before it replaces the one on screen.
- **Unavailable media and files** reserve space on first paint. Show a dashed
  placeholder with the filename or media type and an unavailable label.
- **Computer** shows who can act. **Watching** is passive. **You're in control**
  exposes the release action. **Needs you** names the required step. Recovery
  notices state what happened, what remains available and how to retry.

## Adding a skin rule

Keep shared structure and behavior in the base UI. The skin changes presentation
only. Never hide, remove, move or replace controls. Never apply `!important`
to `border-radius` so Settings → Square corners can override it. Use semantic
tokens for component colors. See [Contributing](CONTRIBUTING.md) for project checks.

Every string goes through [shared/i18n](shared/i18n/en.mts) and exists in all
eight locales.

Run [design-system.test.mts](web/tests/design-system.test.mts) for palette,
documentation and skin checks. The contrast tests cover primary ink, muted text,
error text, primary pills and focus rings in both modes of every palette, with
desktop overrides. Check rendered states separately.
