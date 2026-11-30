import { Outlet } from "@tanstack/react-router";
import { useMemo } from "react";
import { homeFor, RefusedPage } from "../components/app/route-state.js";
import { TabNav } from "../components/app/tab-nav.js";
import { usePageContext } from "../navigation/index.js";
import { useRouteTenant } from "../projects/context.js";
import { useActiveAccount } from "./active-account.js";

export function instanceSettingsItems(slug: string) {
  const base = `/o/${slug}/settings/instance`;
  return [
    { to: `${base}/apps`, label: "Apps" },
    { to: `${base}/operator`, label: "Operator" },
  ];
}

export function InstanceSettingsLayout() {
  const account = useActiveAccount();
  const { organization } = useRouteTenant();
  const items = useMemo(() => instanceSettingsItems(organization.slug), [organization.slug]);
  const { breadcrumbs } = usePageContext();
  if (!account.isInstanceOperator) {
    return <InstanceRefusal section={breadcrumbs.at(-1)?.label} slug={organization.slug} />;
  }

  return (
    <>
      <TabNav label="Instance settings" items={items} />
      <Outlet />
    </>
  );
}

export function InstanceRefusal({ section, slug }: { section: string | undefined; slug: string }) {
  const description =
    section === "Operator"
      ? "You don't have operator access. Ask the person who runs this Hub if you need it."
      : "Only an instance operator can view app setup. Ask the person who runs this Hub to set up apps for you.";
  return (
    <RefusedPage title="Instance operators only" description={description} home={homeFor(slug)} />
  );
}
