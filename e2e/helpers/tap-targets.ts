import { expect, type Locator, type Page } from "@playwright/test";

const CONTROLS =
  "input:not([type=checkbox]):not([type=radio]):not([type=hidden]), select, [role=combobox]";
const FIELDS = `main ${CONTROLS.replaceAll(", ", ", main ")}, [role=dialog] ${CONTROLS.replaceAll(", ", ", [role=dialog] ")}`;

export interface Size {
  name: string;
  width: number;
  height: number;
}

/** Every text field, native select, Select and combobox on the page, as drawn at the current width. */
export async function fieldSizes(page: Page): Promise<Size[]> {
  return page.locator(FIELDS).evaluateAll((elements) =>
    elements
      .filter(
        (element) =>
          element.getBoundingClientRect().width > 0 &&
          element.closest("[aria-hidden='true']") === null,
      )
      .map((element) => {
        const box = element.getBoundingClientRect();
        const slot = element.getAttribute("data-slot") ?? element.getAttribute("type") ?? "";
        return {
          name: `${element.tagName.toLowerCase()}:${slot}`,
          width: Math.round(box.width),
          height: Math.round(box.height),
        };
      }),
  );
}

/**
 * How far a link answers to a pointer, walking out from its centre in half-pixel steps. A box that
 * a sibling paints over, or that sticks out past what the page draws, is shorter than it measures.
 */
export async function hitExtent(link: Locator): Promise<{ width: number; height: number }> {
  await link.scrollIntoViewIfNeeded();
  return link.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const owns = (x: number, y: number) => {
      const found = document.elementFromPoint(x, y);
      return found !== null && element.contains(found);
    };
    const reach = (horizontal: boolean, sign: number) => {
      let distance = 0;
      for (; distance < 60; distance += 0.5) {
        const x = box.x + box.width / 2 + (horizontal ? sign * distance : 0);
        const y = box.y + box.height / 2 + (horizontal ? 0 : sign * distance);
        if (!owns(x, y)) break;
      }
      return distance;
    };
    return {
      width: reach(true, -1) + reach(true, 1),
      height: reach(false, -1) + reach(false, 1),
    };
  });
}

/**
 * Tabs to the link and returns where its focus ring is drawn, outline offset and width included,
 * with the ring colour, the nearest painted background behind the link and the box of its nav.
 */
export async function focusRing(
  page: Page,
  link: Locator,
): Promise<{
  top: number;
  left: number;
  right: number;
  bottom: number;
  width: number;
  color: string;
  background: string;
  frame: { top: number; left: number; right: number; bottom: number };
}> {
  for (let press = 0; press < 12; press += 1) {
    if (await link.evaluate((element) => element === document.activeElement)) break;
    await page.keyboard.press("Tab");
  }
  await expect(link).toBeFocused();
  return link.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const grow = Number.parseFloat(style.outlineOffset) + Number.parseFloat(style.outlineWidth);
    let surface: Element | null = element;
    while (surface !== null && getComputedStyle(surface).backgroundColor === "rgba(0, 0, 0, 0)") {
      surface = surface.parentElement;
    }
    const frame = (element.closest("nav") ?? element).getBoundingClientRect();
    return {
      top: box.top - grow,
      left: box.left - grow,
      right: box.right + grow,
      bottom: box.bottom + grow,
      frame: { top: frame.top, left: frame.left, right: frame.right, bottom: frame.bottom },
      width: Number.parseFloat(style.outlineWidth),
      color: style.outlineColor,
      background: surface === null ? "" : getComputedStyle(surface).backgroundColor,
    };
  });
}

function opaqueChannels(color: string): [number, number, number] {
  const channels = (color.match(/[\d.]+/gu) ?? []).map(Number);
  const [red, green, blue, alpha = 1] = channels;
  if (red === undefined || green === undefined || blue === undefined || alpha < 1) {
    throw new Error(`Expected an opaque rgb() colour, got ${color}`);
  }
  return [red, green, blue];
}

function relativeLuminance(color: string): number {
  const [red, green, blue] = opaqueChannels(color).map((channel) => {
    const unit = channel / 255;
    return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (red ?? 0) + 0.7152 * (green ?? 0) + 0.0722 * (blue ?? 0);
}

/** WCAG contrast ratio of two computed opaque `rgb()` colours. */
export function contrastRatio(first: string, second: string): number {
  const [light = 0, dark = 0] = [relativeLuminance(first), relativeLuminance(second)].sort(
    (left, right) => right - left,
  );
  return (light + 0.05) / (dark + 0.05);
}

export async function expectNoSidewaysScroll(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}
