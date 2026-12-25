import { Link } from "@tanstack/react-router";
import { useMemo } from "react";

import { PHONE_LINK } from "../components/app/phone-link.js";
import type { ToastInput } from "../components/app/toast-store.js";

function ViewTriggerLink({
  organizationSlug,
  triggerId,
}: {
  organizationSlug: string;
  triggerId: string;
}) {
  const params = useMemo(() => ({ organizationSlug, triggerId }), [organizationSlug, triggerId]);
  return (
    <Link
      to="/o/$organizationSlug/triggers/$triggerId"
      params={params}
      className={`text-link underline underline-offset-4 ${PHONE_LINK}`}
    >
      View trigger
    </Link>
  );
}

/**
 * The confirmation after the editor saves. The id carries the organization so a save in one
 * never replaces another organization's toast that is only hidden while it is not open.
 * A new trigger has no id yet, so only an edit can offer View.
 */
export function savedToast(
  organizationSlug: string,
  triggerId: string | undefined,
  warnings: readonly string[] = [],
): ToastInput {
  const identity = {
    id: `trigger-saved:${organizationSlug}`,
    scope: organizationSlug,
    title: "Trigger saved",
    ...(warnings.length === 0 ? {} : { description: warnings.join(" ") }),
  };
  if (triggerId === undefined) return identity;
  return {
    ...identity,
    action: <ViewTriggerLink organizationSlug={organizationSlug} triggerId={triggerId} />,
  };
}
