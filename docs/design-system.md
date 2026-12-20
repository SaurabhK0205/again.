# Design System & Messaging UX — again.

**Last Updated:** 2026-12-20  
**References Inspected:**
- `impeccable` (`~/.agents/skills/impeccable/SKILL.md`)
- `emil-design-eng` (`~/.agents/skills/emil-design-eng/SKILL.md`)
- `stageshow` (`benjitaylor-skills/stageshow/SKILL.md`)
- `gravitas` (`~/.agents/skills/gravitas/SKILL.md`)
- *Note:* `getdesgin.md` / `getdesign.md` was searched locally and does not exist.

---

## 1. Brand & Aesthetic Philosophy

**Wordmark:** `again.` (always lowercase, always with the trailing period — quiet finality and continuity).  
**Character:** Calm, personal, trustworthy, unhurried. Like a well-made linen audio archive or a quiet room — never a SaaS dashboard, never a neon AI assistant.

### What `again.` Explicitly Avoids
- Gradients, glassmorphism, glowing edges, purple/cyan AI sparkles.
- Unnecessary cards, nested borders, and decorative waveforms.
- Sentimental clichés or chatty bot persona ("Hey there! 🎉 I'm so excited to save your awesome memory!").

---

## 2. Color System (Light-First, Calm Dark Optional)

Do not default to dark mode. `again.` is a personal archive read in daylight and evening alike:
- **Primary Theme (Warm Paper Light):**
  - Ground: `#F9F8F6` (warm archival paper)
  - Surface: `#FFFFFF` (crisp card/row surface with `1px solid #E7E5E0` hairline)
  - Primary Ink: `#1C1B19` (deep charcoal, never pure `#000000` on paper)
  - Muted Ink: `#6E6B65` (metadata, durations, timestamps)
  - Accent: `#B85D3B` (warm terracotta — used sparingly for primary play/save action only)
  - Destructive: `#B9382C` (delete confirmation only)
- **Optional Dark Theme (Quiet Evening):**
  - Ground: `#121110`, Surface: `#1B1A18`, Border: `#2C2A27`, Ink: `#F2EFE9`, Muted: `#9A958C`, Accent: `#D47A57`.

---

## 3. Typography & Spacing

- **UI / Body:** System UI stack (`-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`) for instant load and native legibility (`Operate` mode per `impeccable`).
- **Recording IDs & Durations (`AG-0001`, `0:42`):** `ui-monospace, SFMono-Regular, Menlo, monospace` with `font-variant-numeric: tabular-nums` so columns align cleanly.
- **Scale & Restraint (Benji Taylor / `stageshow` principle):** Show 3 to 7 real data points per row/view (ID, user label, duration, date). Zero filler bars or decorative chrome.
- **Spacing:** 4px base grid (`8px`, `12px`, `16px`, `24px`, `32px`), generous breathing room, `44px` minimum touch targets on mobile.

---

## 4. Motion, Interactions & Accessibility (Emil Kowalski Principles)

- **Frequency Rule:** Never animate high-frequency actions (keyboard navigation, rapid play/pause toggles, list item selection).
- **Press Feedback:** Subtle `transform: scale(0.97)` on `:active` with `transition: transform 150ms cubic-bezier(0.23, 1, 0.32, 1)`.
- **Entrances/Exits:** Use custom `ease-out` (`cubic-bezier(0.23, 1, 0.32, 1)`), stay under `250ms`, never animate from `scale(0)` (use `scale(0.96)` + `opacity: 0`).
- **Interruptibility:** Prefer CSS transitions over `@keyframes` for stateful UI (toasts, confirmation drawers).
- **Accessibility:** Respect `prefers-reduced-motion: reduce` (disable transforms/transitions), WCAG AA contrast (`>= 4.5:1`), full keyboard play/pause (`Space`), visible focus rings (`2px solid` accent).

---

## 5. Messaging UX (Primary Product Surface)

Tone: Plain, calm, concise, respectful. No emojis unless functionally clear; no exclamation-mark spam; stay well under Meta's character limits.

| Scenario | Bot Message Copy |
| :--- | :--- |
| **Welcome** | `Send or forward a voice note here to keep it.`<br>`Type help anytime for commands.` |
| **Successful Save** | `Saved as AG-0001 (0:42).`<br>`Reply "rename AG-0001 Mom" to label it, or "play AG-0001" anytime.` |
| **Failed Upload** | `I couldn't retrieve that audio before the link expired. Please send it again.` |
| **Naming / Rename** | `Updated AG-0001 to "Mom".` |
| **Replay** | *(Sends audio attachment)* `AG-0001 — Mom (0:42)` |
| **Multiple Matches** | `Found 3 clips for "Mom":`<br>`AG-0001 (Dec 12) · AG-0004 (Dec 15) · AG-0009 (Dec 19)`<br>`Reply with an ID (e.g. "play AG-0009") or "play mom latest".` |
| **Empty Vault** | `No saved voice notes yet. Forward or send a voice note here to save your first one.` |
| **Deletion** | `Permanently delete AG-0001 ("Mom")? This cannot be undone.`<br>`Reply "confirm delete AG-0001" to proceed.` |
| **Deletion Complete** | `AG-0001 has been permanently deleted.` |
| **Storage Limit** | `Your vault has reached its 250 MB free limit. Existing recordings are safe, but new uploads are paused until you delete older clips or export.` |
| **Account Recovery** | `To recover your vault from a lost Instagram account, visit <domain>/recover and enter your recovery code.` |
| **Export** | `Your archive is ready (expires in 15 minutes): <signed-url>` |
| **Account Deletion** | `This will permanently delete all recordings and metadata. Reply "confirm delete all" to proceed.` |

---

## 6. Optional Web Companion (Deferred Post-MVP)

A lightweight web companion is **not** a prerequisite for MVP. If built later (P2+), it serves only as a quiet, private listening room:
- Simple list grouped by user-assigned person labels, native `<audio>` or minimal custom scrubber (no decorative waveform required), `Export`, and `Delete my data`.
- Zero `innerHTML` with user-supplied labels (always `textContent` / framework escaping).
