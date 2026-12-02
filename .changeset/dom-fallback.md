---
"@abubakarsiddiik/substrate": minor
"@abubakarsiddiik/server": patch
---

`view` no longer returns an empty page when the accessibility tree hides the app. This is what an app looks like when a closed modal leaves `aria-hidden` on its root (#190). The snapshot reads controls from the DOM when the tree has none, or when most clickable elements sit under an `aria-hidden` or `inert` ancestor (a cookie banner outside the root no longer blocks it). It does not do this while a visible dialog or progress bar shows the app is hiding the rest on purpose. Roles come from `role` or the tag. Names follow the accessible-name order (`aria-labelledby`, `aria-label`, `<label>`, visible text, then `title`), so a locator recorded now still matches once the tree can see the control. A wrapper with a listener around other controls is left out. These controls are marked `dom: true` (`[dom]` in `view`), `domFallback` names what hides them (`aria-hidden on #__next`), and they act like any other ref.

Names drop zero-width spaces, word joiners and direction marks, and locators are compared with the same cleaning, so maps recorded with them keep matching. Joiners that Persian, Indic scripts and emoji need are kept.
