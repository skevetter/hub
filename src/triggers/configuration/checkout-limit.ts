/**
 * Ready-made settings that let an unattended agent work inside its own checkout without asking.
 * They are ordinary `mode` and provider options, written into the form for the author to read and
 * change; nothing here applies unless the author chooses it.
 */
export interface CheckoutLimit {
  mode: string;
  options: Readonly<Record<string, unknown>>;
  /** What the agent may then do, and what it still may not. */
  explanation: string;
}

const CHECKOUT_LIMITS: Readonly<Record<string, CheckoutLimit>> = {
  claude: {
    mode: "acceptEdits",
    options: {
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        autoAllowBashIfSandboxed: true,
        allowUnsandboxedCommands: false,
        network: { strictAllowlist: true },
      },
      // Claude still asks about some commands, such as ones with `$?`, inside its sandbox.
      // The sandbox is what holds them, so no command needs an approval.
      allowedTools: ["Bash"],
      // `mcp__paseo` is the daemon's own tools, which start and steer other agents.
      disallowedTools: ["AskUserQuestion", "WebFetch", "WebSearch", "mcp__paseo"],
      // The checkout's own settings can add hooks, which run outside the sandbox.
      extraArgs: { "setting-sources": "user" },
    },
    explanation:
      "Claude edits the checkout and runs any command in its sandbox: no network, and no writes outside the checkout and temporary files. It can still read other files on the daemon host. It does not load the checkout's .claude settings or CLAUDE.md. A Linux host needs bubblewrap and socat.",
  },
  codex: {
    mode: "auto",
    options: { approval_policy: "never" },
    explanation:
      "Codex edits and runs commands in its workspace sandbox and never asks: no network, and no writes outside the checkout and temporary files. It can still read other files on the daemon host.",
  },
};

export function checkoutLimit(provider: string): CheckoutLimit | undefined {
  return Object.hasOwn(CHECKOUT_LIMITS, provider) ? CHECKOUT_LIMITS[provider] : undefined;
}

function parseOptions(text: string): Record<string, unknown> | undefined {
  if (text.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? Object.fromEntries(Object.entries(parsed))
      : undefined;
  } catch {
    return undefined;
  }
}

/** The form's provider options with the limit's keys set, or `undefined` if they are not JSON. */
export function withCheckoutLimit(
  limit: CheckoutLimit,
  providerOptions: string,
): string | undefined {
  const current = parseOptions(providerOptions);
  return current === undefined
    ? undefined
    : JSON.stringify({ ...current, ...limit.options }, null, 2);
}

/** Whether the options already hold everything the limit would set. */
export function hasCheckoutOptions(limit: CheckoutLimit, providerOptions: string): boolean {
  const current = parseOptions(providerOptions);
  return (
    current !== undefined &&
    Object.entries(limit.options).every(([key, value]) => isDeepEqual(current[key], value))
  );
}

/** The options the author wrote that the limit would overwrite with something else. */
export function replacedOptions(limit: CheckoutLimit, providerOptions: string): string[] {
  const current = parseOptions(providerOptions) ?? {};
  return Object.entries(limit.options)
    .filter(([key, value]) => Object.hasOwn(current, key) && !isDeepEqual(current[key], value))
    .map(([key]) => key);
}

function isDeepEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
