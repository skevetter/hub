import type { ReactNode } from "react";

import { Section } from "../components/app/section.js";

/** One part of the trigger editor: a ruled section whose fields keep the form's rhythm. */
export function EditorPart({
  children,
  ...heading
}: {
  title?: string;
  label?: string;
  description?: string;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <Section {...heading}>
      <div className="grid min-w-0 gap-4">{children}</div>
    </Section>
  );
}
