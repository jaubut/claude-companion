# Companion A2UI v2 Design System — Exact OpenAI Intelligent UI

Derived directly from the picked **`Safe` (Pure OpenAI Inline)** direction and OpenAI ChatGPT's Intelligent UI reference frames (`frame_02.jpg`, `frame_03.jpg`, `frame_04.jpg`, `frame_06.jpg`).

Every `companion_catalog_2_0` primitive ships with **zero-prop beauty**: components accept strictly semantic props (`tone`, `density`, `variant`, `columns`), never raw hex colors, custom padding, inline `style`, or arbitrary CSS classes.

---

## 1. Color Tokens

Defined in `client/src/styles/openai-a2ui.css` (`:root` for light mode, `[data-theme="dark"]` and `@media (prefers-color-scheme: dark)` for dark mode).

| Token | Light | Dark | Usage |
|---|---|---|---|
| `--oai-bg` | `#ffffff` | `#212121` | Thread canvas & inline surface ground |
| `--oai-surface` | `#f9f9f9` | `#2a2a2a` | Subtle callout fill, user prompt pill, table header hover |
| `--oai-surface-card` | `#ffffff` | `#262626` | Top-level interactive `Card` and 2-up comparison `Metric` tiles |
| `--oai-pill-track` | `#f4f4f4` | `#2f2f2f` | `Tabs` outer capsule track, neutral `Badge` fill |
| `--oai-pill-active` | `#ffffff` | `#424242` | Active `Tabs` capsule pill |
| `--oai-ink` | `#0d0d0d` | `#ececec` | Primary prose, headings, hero metrics, table values |
| `--oai-ink-secondary` | `#5d5d5d` | `#a3a3a3` | Labels, subtitles, column headers, key-value labels |
| `--oai-ink-muted` | `#8e8ea0` | `#7d7d8a` | Chevrons, secondary timestamps, subtle captions |
| `--oai-hairline` | `#ebebeb` | `rgba(255, 255, 255, 0.10)` | Horizontal dividers, `DataTable` row rules, `Disclosure` borders |
| `--oai-border` | `#e5e5e5` | `rgba(255, 255, 255, 0.12)` | Top-level `Card`, comparison tile, secondary capsule button |
| `--oai-cta-bg` | `#0d0d0d` | `#ffffff` | Primary capsule `Button` fill (`frame_04.jpg`) |
| `--oai-cta-ink` | `#ffffff` | `#0d0d0d` | Primary capsule `Button` label |
| `--oai-cta-hover` | `#262626` | `#e5e5e5` | Primary capsule `Button` hover state |
| `--oai-accent` | `#2563eb` | `#60a5fa` | Single restrained cobalt semantic accent (status cues, info icon, active indicator) |
| `--oai-accent-soft` | `rgba(37, 99, 235, 0.08)` | `rgba(96, 165, 250, 0.14)` | Accent badge / callout icon tint |
| `--oai-positive` | `#15803d` | `#4ade80` | `tone="positive"` (CI green, approved, DPE eligible) |
| `--oai-positive-soft` | `rgba(21, 128, 61, 0.09)` | `rgba(74, 222, 128, 0.13)` | Positive badge tint |
| `--oai-warning` | `#b45309` | `#fbbf24` | `tone="warning"` (draft excluded, pending review) |
| `--oai-warning-soft` | `rgba(180, 83, 9, 0.09)` | `rgba(251, 191, 36, 0.13)` | Warning badge tint |
| `--oai-danger` | `#b91c1c` | `#f87171` | `tone="danger"` (failed CI, rejected action) |
| `--oai-danger-soft` | `rgba(185, 28, 28, 0.09)` | `rgba(248, 113, 113, 0.13)` | Danger badge tint |

---

## 2. Typography

- **Sans stack (`--oai-font`):** `-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif`
- **Mono stack (`--oai-mono`):** `ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace`
- **Tabular numerals:** Every `Metric`, `DataTable` numeric cell, count badge, and dollar/rate button applies `font-variant-numeric: tabular-nums` (SwiftUI: `.monospacedDigit()`).

| Role | Size / Line-height | Weight | Tracking | Selector |
|---|---|---|---|---|
| Hero Metric (`Metric` default) | `28px / 1.15` | `600` | `-0.025em` | `.oai-metric-value` |
| Compact Metric (`Metric` inline) | `20px / 1.2` | `600` | `-0.02em` | `.oai-metric--compact .oai-metric-value` |
| Card Title (`Text` `variant="title"`) | `16px / 1.35` | `600` | `-0.015em` | `.oai-text--title` |
| Subtitle (`Text` `variant="subtitle"`) | `14px / 1.4` | `500` | `-0.01em` | `.oai-text--subtitle` |
| Thread Prose (`Text` `variant="body"`) | `15px / 1.55` | `400` | `0` | `.oai-text--body` |
| Caption / Key Label (`Text` `variant="caption"`) | `13px / 1.4` | `400` | `0` | `.oai-text--caption` |
| Table Header (`DataTable` `th`) | `12px / 1.3` | `500` | `0` | `.oai-table th` |
| Monospace ID / SHA (`Text` `variant="mono"`) | `12.5px / 1.4` | `400` | `0` | `.oai-text--mono` |

---

## 3. Spacing, Radii & Elevation

| Token | Value | Usage |
|---|---|---|
| `--oai-space-1` | `4px` | Pill inner padding, tight label-to-value gap |
| `--oai-space-2` | `8px` | Action button gap, badge gap, key-value row padding |
| `--oai-space-3` | `12px` | `Grid` gap (`sm`), callout padding, section gap |
| `--oai-space-4` | `16px` | Top-level `Card` horizontal padding, comparison tile padding |
| `--oai-space-5` | `20px` | Top-level `Card` vertical breathing room on desktop |
| `--oai-radius-card` | `16px` | Top-level `Card` and comparison `Metric` tiles (`frame_03` / `frame_04`) |
| `--oai-radius-inner` | `12px` | `Callout` strip, `TextField` |
| `--oai-radius-pill` | `9999px` | Primary/secondary `Button`, `Tabs` track & active pill, `Badge` |
| `--oai-shadow-pill` | `0 1px 2px rgba(0, 0, 0, 0.06)` | Active `Tabs` pill subtle lift (light mode only) |

**Touch targets:** All interactive controls (`Button`, `Tabs` buttons, `Disclosure` trigger, `CheckBox` tap label, sortable table headers) enforce `min-height: 44px` on coarse pointers / mobile (`<= 580px`) and clean `>= 36px` (`44px` checkbox/tab/button default) on desktop.

---

## 4. Phase 1 Catalog Primitives (`companion_catalog_2_0`)

All 10 v1.0 `basic_catalog_1_0` primitives (`Card`, `Column`, `Row`, `Divider`, `Text`, `Badge`, `Button`, `CheckBox`, `ChoicePicker`, `TextField`) remain 100% supported alongside the 6 Phase 1 primitives:

1. **`Grid` (`.oai-grid`, `.oai-grid--cols-2`, `.oai-grid--cols-3`)**
   - Responsive `grid-template-columns: repeat(N, minmax(0, 1fr))` collapsing cleanly to 1 column below `580px` (`390px` iPhone).
   - Used both for open inline metric strips inside a `Card` (no nested card borders) and top-level 2-up comparison tiles (`frame_03.jpg`).
2. **`Metric` (`.oai-metric`, `.oai-metric--tile`)**
   - Displays crisp `label`, bold `tabular-nums` `value`, optional semantic `delta` badge, optional `sublabel`, and optional hairline-divided `rows` (`label` left, `value` right).
   - Default `inline` variant has zero card border (eliminating box-inside-box clutter); `tile` variant renders the subtle `1px solid var(--oai-border)` `16px`-radius comparison panel directly matching OpenAI's Seattle vs. Portland cards (`frame_03.jpg`).
3. **`Callout` (`.oai-callout`, `.oai-callout--neutral|accent|positive|warning|danger`)**
   - Calm understated notice strip (`background: var(--oai-surface)`, `border: 1px solid var(--oai-hairline)`, `border-radius: 12px`) with a restrained 18px semantic icon circle and concise bold title + body text.
4. **`Disclosure` (`.oai-disclosure`, `.oai-disclosure-trigger`, `.oai-disclosure-panel`)**
   - Hairline top/bottom progressive disclosure (`border-top: 1px solid var(--oai-hairline)`) directly inside the surface — zero nested card wrapper.
   - Binds open state to `/ui/*` (`openPath`) so user toggles survive progressive streaming updates.
5. **`DataTable` (`.oai-table-wrap`, `.oai-table`, `.oai-table--compact`)**
   - Exact OpenAI `frame_02.jpg` craft: ultra-light `1px solid var(--oai-hairline)` horizontal dividers ONLY, zero vertical borders, zero zebra striping, muted header row, right-aligned `tabular-nums` numeric columns.
   - Supports optional row selection (`selectable` + `selectionPath: "/ui/..."` with indeterminate select-all checkbox) and column sorting (`sortable` + `sortPath: "/ui/..."`).
   - Below `580px` (`390px` phone), collapses gracefully into stacked 2-line scannable rows with zero horizontal scroll overflow.
6. **`Tabs` (`.oai-tabs`, `.oai-tab-list`, `.oai-tab`)**
   - Calm OpenAI capsule track (`border-radius: 9999px`) with smooth single-row layout (3-column equal/fit grid on mobile so tabs never wrap inside a `9999px` capsule), optional tabular count badges, bound to `/ui/*` (`activePath`).

---

## 5. Do / Don't

**Do:**
- Keep top-level cards calm (`1px solid var(--oai-border)`, `16px` radius, `0` drop shadow) and separate inner sections with `1px` horizontal hairlines (`--oai-hairline`).
- Render 2-column comparisons directly on the thread canvas (`frame_03.jpg`) without wrapping them in an extra outer card.
- Use `tabular-nums` (`.oai-tnum` / SwiftUI `.monospacedDigit()`) for every dollar amount, count, percentage, and hour figure.
- Preserve all `/ui/*` local interaction state (tabs, disclosures, checkboxes, sorts) across incoming server `updateDataModel` / `updateComponents` streams.

**Don't:**
- Never nest bordered gray boxes inside bordered white cards (no card-inside-card clutter).
- Never add vertical gridlines, heavy drop shadows, zebra-striped table rows, neon gradients, or decorative status badges.
- Never allow raw hex colors, arbitrary padding, inline `style`, `className`, or executable JS expressions in A2UI payloads or JSX authoring.
- Never allow capsule pill tab containers (`border-radius: 9999px`) to wrap onto two lines on 390px mobile viewports.

---

## 6. SwiftUI Parity Mapping (Follow-Up in `claude-companion-ios`)

| A2UI v2 Primitive | Native SwiftUI Equivalent |
|---|---|
| `Grid` | `LazyVGrid(columns: adaptive/flexible, spacing: 12)` |
| `Metric` | `VStack(alignment: .leading)` + `.font(.title2.weight(.semibold)).monospacedDigit()` + hairline `Divider()` key-value rows |
| `Callout` | `HStack(alignment: .top, spacing: 10)` on `Color(.secondarySystemGroupedBackground)` with `12pt` corner radius |
| `Disclosure` | Native `DisclosureGroup(isExpanded: bindingToUiPath)` separated by hairline `Divider()` |
| `DataTable` | Pure hairline `VStack` rows with `Divider()`, `.monospacedDigit()`, and stacked compact rows on `.compact` horizontalSizeClass |
| `Tabs` | Capsule `HStack` / `Picker(...).pickerStyle(.segmented)` bound to `/ui/*` |
