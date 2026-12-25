import type { HomeSnapshot } from "./dashboard.js";
import type { ProfileAvailability } from "./checklist.js";

export type TrySurfaceKey = "linear" | "github" | "sessions";

export interface TryExample {
  title: string;
  /** What the agent does with it, in one line. */
  description: string;
  /** The text to send. Written to work as it stands, with nothing to fill in. */
  prompt: string;
}

/** A page under the organization. */
export type SurfacePath =
  | "connections"
  | "sessions/new"
  | "sessions/profiles"
  | "triggers/new/edit"
  | `triggers/${string}`;

export interface TrySurface {
  key: TrySurfaceKey;
  label: string;
  /** Where the prompt goes, and what has to exist for it to start an agent. */
  where: string;
  /** Ready now, one step of setup away, or blocked on something the reader may not be able to do. */
  readiness: "ready" | "setup" | "blocked";
  /** The one thing still missing, as a link to where it is made. Absent when nothing is. */
  next?: { label: string; path: SurfacePath };
  examples: readonly TryExample[];
}

const LINEAR_EXAMPLES: readonly TryExample[] = [
  {
    title: "Plan the work",
    description: "Reads the issue and its comments, then replies with a plan.",
    prompt:
      "Read this issue and its comments, then reply with a step-by-step plan and the questions that are still open.",
  },
  {
    title: "Find the cause",
    description: "Investigates a bug report in the repository before changing anything.",
    prompt:
      "Reproduce this bug in the repository, find the cause, and reply with what you found. Do not change any code yet.",
  },
  {
    title: "Make the change",
    description: "Implements the issue on a branch and reports back.",
    prompt:
      "Implement this issue on a new branch, run the tests, and reply with a summary of the change and anything you could not finish.",
  },
];

const GITHUB_PULL_REQUEST_EXAMPLES: readonly TryExample[] = [
  {
    title: "Review a pull request",
    description: "Reads the diff and comments with what it found.",
    prompt:
      "Review this pull request for bugs and missing tests, and comment with what you found, most serious first.",
  },
  {
    title: "Summarize the changes",
    description: "Summarizes the diff for a reviewer.",
    prompt:
      "Read the pull request diff and comment with what changed and how a reviewer can verify it.",
  },
  {
    title: "Investigate failing checks",
    description: "Finds the cause of a failed check and proposes a fix.",
    prompt:
      "Find out why the checks on this pull request fail and comment with the cause and a proposed fix.",
  },
];

const SESSION_EXAMPLES: readonly TryExample[] = [
  {
    title: "Get oriented",
    description: "A first message for a repository the agent has not seen.",
    prompt:
      "Read this repository and tell me how it is laid out, how to run the tests, and what looks risky.",
  },
  {
    title: "Review my branch",
    description: "Compares the current branch with main and lists problems.",
    prompt:
      "Review the changes on the current branch against main and list the problems you find, most serious first.",
  },
  {
    title: "Fix a failing test",
    description: "Runs the tests and works on the first failure with you.",
    prompt:
      "Run the test suite, pick the first failing test, explain why it fails, and propose a fix before you change anything.",
  },
];

/**
 * The examples, each with the one thing still standing between the reader and trying it. What is
 * missing is read from records: a connection, an enabled trigger that listens to that app, a
 * session profile. Sessions are left out entirely while the feature is off.
 */
export function thingsToTry(
  snapshot: Pick<HomeSnapshot, "connections" | "triggers" | "sessionStarted">,
  profiles: ProfileAvailability = null,
  canManageProfiles = false,
): TrySurface[] {
  const surfaces: TrySurface[] = [
    appSurface(snapshot, "linear", "Linear", canManageProfiles),
    appSurface(snapshot, "github", "GitHub", canManageProfiles),
  ];
  if (snapshot.sessionStarted !== null && profiles !== null) {
    surfaces.push({
      key: "sessions",
      label: "Sessions",
      ...sessionGuidance(profiles, canManageProfiles),
      examples: SESSION_EXAMPLES,
    });
  }
  return surfaces;
}

/**
 * The surface to open on: one the reader can try now, then one that is connected and only needs
 * a trigger or a profile, then the first. A surface still waiting for a connection is last, so
 * the card does not open on an app this Hub has never had.
 */
export function defaultSurface(surfaces: readonly TrySurface[]): TrySurface | undefined {
  for (const readiness of ["ready", "setup", "blocked"] as const) {
    const found = surfaces.find((surface) => surface.readiness === readiness);
    if (found !== undefined) return found;
  }
  return undefined;
}

function sessionGuidance(
  profiles: NonNullable<ProfileAvailability>,
  canManage: boolean,
): Pick<TrySurface, "where" | "next" | "readiness"> {
  if (profiles === "checking") return { where: "Checking session profiles.", readiness: "blocked" };
  if (profiles === "unavailable") {
    return { where: "Session profiles could not be loaded.", readiness: "blocked" };
  }
  if (profiles > 0) {
    return {
      where: "Choose an active profile and send one of these as the first message.",
      next: { label: "New session", path: "sessions/new" },
      readiness: "ready",
    };
  }
  return canManage
    ? {
        where: "Create a session profile to choose the daemon, folder and agent.",
        next: { label: "Create a profile", path: "sessions/profiles" },
        readiness: "setup",
      }
    : { where: "Ask an organization admin to create a session profile.", readiness: "blocked" };
}

function appSurface(
  snapshot: Pick<HomeSnapshot, "connections" | "triggers">,
  provider: "linear" | "github",
  label: string,
  canManage: boolean,
): TrySurface {
  const connected = snapshot.connections.filter((connection) => connection.provider === provider);
  const examples = provider === "linear" ? LINEAR_EXAMPLES : GITHUB_PULL_REQUEST_EXAMPLES;
  if (connected.length === 0) {
    return {
      key: provider,
      label,
      where: `${label} is not connected yet. Connect it to continue setup.`,
      next: { label: `Connect ${label}`, path: "connections" },
      readiness: "blocked",
      examples,
    };
  }
  const healthy = connected.filter(({ needsAuthorization }) => !needsAuthorization);
  if (healthy.length === 0) {
    return {
      key: provider,
      label,
      where: `${label} needs authorization. Review its connections before trying these prompts.`,
      next: { label: "Open connections", path: "connections" },
      readiness: "blocked",
      examples,
    };
  }
  const matching = findCommentTrigger(snapshot.triggers, provider);
  if (matching === undefined) {
    return missingTriggerSurface({
      provider,
      label,
      name: healthy[0]?.label ?? label,
      canManage,
      examples,
    });
  }
  const location = healthy.length === 1 ? ` in ${healthy[0]?.label ?? label}` : "";
  return matchedAppSurface(matching, provider, label, location);
}

function missingTriggerSurface({
  provider,
  label,
  name,
  canManage,
  examples,
}: {
  provider: "linear" | "github";
  label: string;
  name: string;
  canManage: boolean;
  examples: readonly TryExample[];
}): TrySurface {
  return {
    key: provider,
    label,
    where: canManage
      ? `${name} is connected. Create a comment trigger and configure its filters and reply output.`
      : `${name} is connected. Ask an organization admin to create a trigger.`,
    ...(canManage ? { next: { label: "New trigger", path: "triggers/new/edit" } } : {}),
    readiness: "setup",
    examples,
  };
}

function matchedAppSurface(
  matching: NonNullable<ReturnType<typeof findCommentTrigger>>,
  provider: "linear" | "github",
  label: string,
  location: string,
): TrySurface {
  const { trigger, event, comment } = matching;
  const { commentPrefix, hasReplyOutput } = event;
  if (hasReplyOutput && commentPrefix === null) {
    return {
      key: provider,
      label,
      where: `${trigger.name} only starts for comments that match its filters.`,
      next: { label: "Open trigger", path: `triggers/${trigger.id}` },
      readiness: "setup",
      examples: [],
    };
  }
  return {
    key: provider,
    label,
    where: hasReplyOutput
      ? `${comment.action}${location} with one of these where ${trigger.name} is configured to run.`
      : `${trigger.name} needs a reply output for the answer to appear on the ${comment.pullRequest ? "pull request" : "issue"}.`,
    readiness: hasReplyOutput ? "ready" : "setup",
    examples: commentPrefix === null ? [] : commentExamples(event.on, commentPrefix),
  };
}

function findCommentTrigger(triggers: HomeSnapshot["triggers"], provider: "linear" | "github") {
  const listening = triggers.flatMap((trigger) => {
    if (!trigger.enabled) return [];
    return (trigger.commentEvents ?? []).flatMap((event) => {
      const comment = COMMENT_EVENTS.get(event.on);
      return comment !== undefined && event.on.startsWith(`${provider}.`)
        ? [{ trigger, event, comment }]
        : [];
    });
  });
  return (
    listening.find(({ event }) => event.hasReplyOutput && event.commentPrefix !== null) ??
    listening.find(({ event }) => event.hasReplyOutput) ??
    listening[0]
  );
}

const ISSUE_COMMENT = { action: "Comment on an issue", pullRequest: false } as const;
const PULL_REQUEST_COMMENT = { action: "Comment on a pull request", pullRequest: true } as const;
const COMMENT_EVENTS = new Map<string, { action: string; pullRequest: boolean }>([
  ["linear.comment_created", ISSUE_COMMENT],
  ["github.issue_comment_created", ISSUE_COMMENT],
  ["github.pull_request_comment_created", PULL_REQUEST_COMMENT],
  ["github.issue_comment", PULL_REQUEST_COMMENT],
  [
    "github.pull_request_review_comment",
    { action: "Leave an inline review comment on a pull request", pullRequest: true },
  ],
  [
    "github.pull_request_review_comment_created",
    { action: "Leave an inline review comment on a pull request", pullRequest: true },
  ],
]);

export function isTryCommentEvent(event: string): boolean {
  return COMMENT_EVENTS.has(event);
}

export function commentExamples(event: string, prefix: string): readonly TryExample[] {
  const examples =
    COMMENT_EVENTS.get(event)?.pullRequest === true
      ? GITHUB_PULL_REQUEST_EXAMPLES
      : LINEAR_EXAMPLES;
  return prefix === ""
    ? examples
    : examples.map(({ title, description, prompt }) => ({
        title,
        description,
        prompt: `${prefix} ${prompt}`,
      }));
}
