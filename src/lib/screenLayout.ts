/**
 * How the app lays itself out at a given window width.
 *
 * - Phones (under 768 px): the main menu is a drawer, the workspace panels
 *   open over the page.
 * - Tablets (768 to 1099 px, an iPad in portrait): the main menu is a strip of
 *   icons and the workspace panels open over the page. Before, the desktop
 *   layout was used here: menu 220 + pages 256 + tools 220 left about 120 px
 *   for the document on an 820 px iPad.
 * - A touch screen up to 1279 px (an iPad in landscape): the panels stay
 *   beside the document, but the main menu starts as icons, which gives the
 *   document 156 px more.
 * - Anything wider: the desktop layout.
 */
export const PHONE_BELOW = 768;
export const PANELS_OVERLAY_BELOW = 1100;
export const TOUCH_MENU_ICONS_BELOW = 1280;

/** The workspace's side panels open over the document instead of beside it. */
export function panelsOpenOverPage(width: number): boolean {
  return width < PANELS_OVERLAY_BELOW;
}

/** The main menu starts as a strip of icons (the user can still open it). */
export function menuStartsAsIcons(width: number, touchScreen: boolean): boolean {
  if (width < PHONE_BELOW) return false; // phones use the drawer
  return width < PANELS_OVERLAY_BELOW || (touchScreen && width < TOUCH_MENU_ICONS_BELOW);
}

/** A screen that is used with fingers or a pencil (every iPad reports 5 touch points). */
export function isTouchScreen(): boolean {
  return typeof navigator !== 'undefined' && navigator.maxTouchPoints > 1;
}

/** The tool bar keeps this much room on each side. */
export const TOOLBAR_SIDE_MARGIN = 16;
/** Below this the buttons would be too small to press; the bar is cut instead, as before. */
export const TOOLBAR_MIN_SCALE = 0.6;

/**
 * How much the floating tool bar is scaled so all of its buttons fit the space
 * it has. 1 when it fits. The bar is about 631 px wide and cannot wrap or
 * scroll (its pop-up menus hang from it), so in a narrower space its last
 * buttons used to be cut off.
 */
export function toolbarScale(naturalWidth: number, availableWidth: number): number {
  const room = availableWidth - TOOLBAR_SIDE_MARGIN * 2;
  if (naturalWidth <= 0 || room <= 0 || naturalWidth <= room) return 1;
  return Math.max(TOOLBAR_MIN_SCALE, room / naturalWidth);
}
