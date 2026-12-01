import { relative } from "node:path";

import { recordProgress } from "./test-progress.mjs";

/**
 * Vitest prints a file only when it finishes. This notes each queue, start and end, so a hang
 * names its file. Queued fires before setup files and imports run, which start does not cover.
 */
export default class ProgressReporter {
  onTestModuleQueued(module) {
    this.note("queued", module);
  }

  onTestModuleCollected(module) {
    this.note("collected", module);
  }

  onTestModuleStart(module) {
    this.note("start", module);
  }

  onTestModuleEnd(module) {
    this.note("end", module);
  }

  note(event, module) {
    const path = process.env.HUB_TEST_PROGRESS_FILE;
    if (!path) return;
    try {
      const root = module.project?.config?.root ?? process.cwd();
      recordProgress(path, event, relative(root, module.moduleId));
    } catch {
      // A full disk must not turn into a Vitest reporter error that fails the shard.
    }
  }
}
