import type { CSSProperties } from "react";

export const SIDEBAR_STYLE: CSSProperties & {
  "--sidebar-width": string;
  "--shell-bottom-safe-area": string;
  "--shell-bottom-bar": string;
} = {
  "--sidebar-width": "14.5rem",
  "--shell-bottom-safe-area": "env(safe-area-inset-bottom)",
  "--shell-bottom-bar": "calc(var(--spacing) * 14 + var(--shell-bottom-safe-area))",
};

/** The dimensions the first-paint frame shares with the signed-in shell, so nothing moves between them. */
export const INSET_CLASS = "pb-[var(--shell-bottom-bar)] md:pb-0";
export const CONTENT_CLASS = "flex flex-1 flex-col p-4 outline-none md:p-8";
