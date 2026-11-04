/**
 * Reduced-motion helpers for Svelte transitions. Transitions are JS-driven, so
 * a CSS media query cannot swap them for something gentler; these helpers keep
 * the state change (opacity) and drop the movement.
 */
export function prefersReducedMotion() {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Duration that collapses to 0 for movement-based transitions (slide, fly). */
export function dur(ms) {
  return prefersReducedMotion() ? 0 : ms;
}

/** Distance for fly transitions: no travel under reduced motion. */
export function dist(px) {
  return prefersReducedMotion() ? 0 : px;
}
