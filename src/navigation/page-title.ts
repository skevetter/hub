export const PRODUCT_TITLE = "Paseo Hub";

/**
 * The document title for the presented route tree: the deepest page that names itself, then the
 * product. The tab, the history list and a screen reader's page-change cue all read this, so every
 * dashboard page needs a title of its own rather than the product name alone.
 */
export function pageTitle(
  matches: readonly { staticData: { breadcrumb?: string | undefined } }[],
): string {
  const page = matches.findLast(({ staticData }) => staticData.breadcrumb !== undefined);
  return page?.staticData.breadcrumb === undefined
    ? PRODUCT_TITLE
    : `${page.staticData.breadcrumb} - ${PRODUCT_TITLE}`;
}
