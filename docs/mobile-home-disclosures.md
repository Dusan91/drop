# Drops home: search and composer disclosures

On the exact home route (`/`), both panels start collapsed at every viewport width. The icon-only Find Drop button is in the page header. The icon-only New Drop button is right-aligned in the home footer, below the timeline and composer and above the navigation on mobile. Both buttons remain available when either panel is open. Each controls only its own panel; both can be open together.

| Button icon | Stable accessible name | Panel and focus target when opened |
| --- | --- | --- |
| Magnifying glass | Find Drop | Reveal the existing search field above the timeline and focus its input. |
| Envelope | New Drop | Reveal the existing form below the timeline and focus its textarea. Opening it does not send a Drop or navigate to Quick Drop. |

Use native `type="button"` controls with decorative icons hidden from assistive technology and a visible keyboard focus indicator. Each button has `aria-controls` pointing to its own panel's stable ID and `aria-expanded` reflecting that panel's actual visibility. Tap, click, Enter, and Space perform the same toggle. Closing returns focus to the invoking button. A collapsed panel takes up no space and its contents are absent from the tab order and accessibility tree.

## Search, drafts, and resizing

- Keep `dropSearch` in `apps/web/src/App.tsx` as the single query for the input, timeline, and empty state. Resizing preserves the exact text. Explicitly closing search clears the query and restores the unfiltered timeline in the same interaction. Clearing text while typing leaves the input open.
- Keep the existing `NewDropComposer` mounted in place. Hiding the home form or changing viewport width preserves unsent text and the selected attachment. Reopening shows the same draft.
- Both buttons stay mounted when switching widths. Resizing preserves each panel's open state and leaves focus where it is.
- Apply these rules only when `onDropHome` is true. On `/quick-drop`, the existing composer is visible at every width regardless of the home envelope's state. Other routes and route-change heading focus retain their current behavior.

## Acceptance checks

1. At mobile and desktop widths, open both panels by keyboard, then close either. Verify its focus and expanded state, and that the other panel is unaffected.
2. Search on desktop, narrow the viewport, and confirm the exact query and its filtered results remain visible. Close search and confirm the full timeline returns.
3. Enter draft text and select a file. Collapse the form, widen, then narrow and reopen. Confirm both draft values survive and neither transition submits the form.
4. Verify Find Drop is in the header and a single New Drop button is right-aligned below the timeline and composer at both widths. On mobile, verify the footer sits above the navigation. With New Drop focused, cross the breakpoint and confirm focus stays on the same button.
5. With the home composer collapsed, navigate to `/quick-drop` and verify the form is immediately available at both widths.
