---
"@abubakarsiddiik/substrate": minor
"@abubakarsiddiik/protocol": minor
"@abubakarsiddiik/runtime": minor
"@abubakarsiddiik/compiler": minor
"@abubakarsiddiik/sources": minor
"@abubakarsiddiik/server": minor
"@abubakarsiddiik/portolan": minor
---

Pages carry their visual context. Icon-only controls are named by their icon, `view` says when a page has images or charts, and a new `screenshot` tool shows them.

- **Icon-only controls.** Chrome drops `aria-hidden` icons from the accessibility tree, so an unlabeled pencil, trash or kebab button had no name. Discovery skipped it and `view` showed `(unnamed)`. The snapshot now reads the icon from the DOM: an SVG `<title>`, a sprite `<use href="#icon-x">`, an icon-set class (`lucide-trash-2`, `fa-pencil`), a Material UI dev build's `data-testid="DeleteIcon"`, a Material ligature, or the image file name, with build hashes and variant numbers removed. The result is a guess, so it is kept in a new `icon` field and never replaces the accessible name. `view` shows `button [icon: trash]`, discovery records the control as `[icon: trash]`, and recorded clicks compile to an `icon` locator (`{ role, icon, ordinal }`). Before, they compiled to an empty `name`, which the map schema rejects.
- **Safety.** `--explore` never clicks an icon-only control, and `map record --gaps` skips one unless `--writes` is passed. The default rules classify icon labels: `trash`, `bin` and `eraser` are destructive, `power` ends the session, and `close`, `x` and `menu` are page chrome.
- **`view` shows images and charts.** After the controls, one line names the images that have text. It also counts images without text (larger than 32px), visible `<canvas>` elements and chart-sized `<svg>` drawings. Chart libraries draw these `aria-hidden` or on a canvas, so the accessibility tree has no trace of them: `images: "Revenue by month"; 2 without text, 1 canvas, 3 svg drawings - call screenshot to see them`. JSON output gets `content` and `icon`. With `max_tokens`, the line takes at most 15% of the budget.
- **`screenshot` tool.** It returns a PNG of the visible page in CSS pixels. Pixels cannot be redacted. The scope's trace records that a screenshot was taken (`kind: "screenshot"`), never the image.
- **`open_site` groups ops by page.** Each page line shows the state id, the URL and the page heading.

**After upgrading:**
- The next crawl adds icon-only controls to the capability ledger as `missing`, so coverage can drop until they are mapped or excluded.
- A map that contains an `icon` locator needs this version of the server to load.
