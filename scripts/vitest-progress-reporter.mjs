import { relative } from "node:path";

import { recordProgress } from "./test-progress.mjs";

/** Vitest prints a file only when it finishes. This notes each start and end, so a hang names its file. */
export default class ProgressReporter {
  onTestModuleStart(module) {
    this.note("start", module);
  }

  onTestModuleEnd(module) {
    this.note("end", module);
  }

  note(event, module) {
    const path = process.env.HUB_TEST_PROGRESS_FILE;
    if (path) recordProgress(path, event, relative(process.cwd(), module.moduleId));
  }
}
