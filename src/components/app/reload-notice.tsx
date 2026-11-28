import { Button } from "../ui/button.js";
import { useStale } from "../../deploy-sync/stale-store.js";

function reloadPage(): void {
  window.location.reload();
}

/**
 * Shown once this tab learns the server runs another build. It never reloads on its own, so a
 * half-written form is not lost; the reader presses Reload when ready. It is an alert because the
 * action they just took may have failed. It stands in the document, so sign-in pages and root errors show it too, and it sits under the toasts: below the header on desktop, where toasts do not go.
 */
export function ReloadNotice() {
  if (!useStale()) return null;
  return (
    <div
      data-slot="reload-notice"
      role="alert"
      className="fixed inset-x-4 top-14 z-30 flex items-start gap-3 rounded-sm border border-input bg-popover p-4 text-popover-foreground shadow-floating md:inset-x-auto md:right-8 md:w-96"
    >
      <div className="grid min-w-0 flex-1 gap-1">
        <p className="text-sm font-strong">Hub was updated</p>
        <p className="text-sm text-muted-foreground">
          This tab is out of date. Reload to continue; your last action may need repeating.
        </p>
      </div>
      <Button type="button" onClick={reloadPage}>
        Reload
      </Button>
    </div>
  );
}
