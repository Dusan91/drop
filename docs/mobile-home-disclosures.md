# Drops home: mobile disclosures

On the exact home route (`/`), use the existing `(max-width: 47.99rem)` breakpoint in `apps/web/src/styles.css`. On a fresh mobile visit, show two icon-only buttons in the page header, with both panels collapsed. The buttons remain available when either panel is open. Each controls only its own panel; both can be open together.

| Button icon | Stable accessible name | Panel and focus target when opened |
| --- | --- | --- |
| Magnifying glass | Find Drop | Reveal the existing search field above the timeline and focus its input. |
| Envelope | New Drop | Reveal the existing form below the timeline and focus its textarea. Opening it does not send a Drop or navigate to Quick Drop. |

Use native `type="button"` controls with decorative icons hidden from assistive technology and a visible keyboard focus indicator. Each button has `aria-controls` pointing to its own panel's stable ID and `aria-expanded` reflecting that panel's actual visibility. Tap, click, Enter, and Space perform the same toggle. Closing returns focus to the invoking button. A collapsed panel takes up no space and its contents are absent from the tab order and accessibility tree.

## Search, drafts, and resizing

- Keep `dropSearch` in `apps/web/src/App.tsx` as the single query for the input, timeline, and empty state. Crossing the breakpoint preserves the exact text. When entering mobile with an active query (`dropSearch.trim()` is nonempty), expand search even if it was previously collapsed. Explicitly closing search clears the query and restores the unfiltered timeline in the same interaction. Clearing text while typing leaves the input open.
- Keep the existing `NewDropComposer` and its file input mounted in place. Hiding the home form or changing viewport width preserves unsent text and the selected file. Reopening shows the same draft. No separate mobile form is needed.
- Above the breakpoint, hide both buttons and always show both panels in their current desktop positions. Remember each mobile disclosure's open state when switching widths. On narrowing, also keep a panel open if focus is inside it. Resizing alone does not move focus unless the focused element would disappear: when widening with focus on a mobile button, transfer focus to its corresponding input or textarea.
- Apply these rules only when `onDropHome` is true. On `/quick-drop`, the existing composer is visible at every width regardless of the home envelope's state. Other routes and route-change heading focus retain their current behavior.

## Acceptance checks

1. At the breakpoint, open both panels by keyboard, then close either. Verify its focus and expanded state, and that the other panel is unaffected.
2. Search on desktop, narrow the viewport, and confirm the exact query and its filtered results remain visible. Close search and confirm the full timeline returns.
3. Enter draft text and select a file. Collapse the form, widen, then narrow and reopen. Confirm both draft values survive and neither transition submits the form.
4. Above the breakpoint, verify the existing desktop layout with no disclosure buttons in the tab order. On mobile, collapse the home composer and navigate to `/quick-drop`; verify the form is immediately available.
