export const PRODUCT_TITLE = "Paseo Hub";
export const NOT_FOUND_TITLE = `Page not found - ${PRODUCT_TITLE}`;

interface TitledMatch {
  status: string;
  _notFound?: boolean | undefined;
  staticData: { breadcrumb?: string | undefined };
}

/**
 * The document title for the presented route tree: the deepest page that names itself, then the
 * product. The tab, the history list and a screen reader's page-change cue all read this, so every
 * dashboard page needs a title of its own rather than the product name alone. A route that
 * rejected with not-found stays in the match list, so it must not lend the page its name.
 */
export function pageTitle(matches: readonly TitledMatch[]): string {
  if (matches.some(({ status, _notFound }) => status === "notFound" || _notFound === true)) {
    return NOT_FOUND_TITLE;
  }
  const page = matches.findLast(
    ({ status, staticData }) => status !== "error" && staticData.breadcrumb !== undefined,
  );
  return page?.staticData.breadcrumb === undefined
    ? PRODUCT_TITLE
    : `${page.staticData.breadcrumb} - ${PRODUCT_TITLE}`;
}
