/** Breakpoint helpers for the responsive shell (mobile-first). */

export const MOBILE_MAX = 767;
export const MOBILE_QUERY = `(max-width: ${MOBILE_MAX}px)`;

/** True when a viewport width should use the mobile (off-canvas drawer) layout. */
export function isMobileWidth(width: number): boolean {
  return width <= MOBILE_MAX;
}

/** Below this width the sidebar is a drawer: next to a 244px sidebar a tablet in portrait would leave too little for the page. */
export const DRAWER_MAX = 959;
export const DRAWER_QUERY = `(max-width: ${DRAWER_MAX}px)`;
