import type {
  ProjectConfigurationStore,
  StoredProjectConfiguration,
} from "../configuration/store.js";
import type { ExternalTrigger } from "./index.js";

/** The configuration an event is matched against: the caller's copy, or the stored revision. */
export async function storedConfiguration(
  { stored, projectId, configurationRevisionId }: ExternalTrigger,
  storeForProject: (projectId: string) => ProjectConfigurationStore,
): Promise<StoredProjectConfiguration | undefined> {
  return stored ?? storeForProject(projectId).getRevision(configurationRevisionId);
}
