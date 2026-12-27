const WORDS = {
  model_authentication_failed: {
    message: "The model service refused the sign-in or API key.",
    next: "Sign in again on the daemon or check the API key it uses.",
  },
  model_rate_limited: {
    message: "The model service refused the call because of a usage or rate limit.",
    next: "Check the account's usage limit and try again when it resets.",
  },
  model_billing_failed: {
    message: "The model service refused the call because of a billing problem.",
    next: "Check the account's balance and billing settings.",
  },
  model_not_found: {
    message: "The model service could not find the selected model.",
    next: "Choose a model available to the account on the trigger step.",
  },
  model_service_unreachable: {
    message: "The agent could not reach the model service.",
    next: "Check that the model service is up and that the daemon can reach it.",
  },
  model_never_answered: {
    message: "The model never answered.",
    next: "Check the account's usage limit and that the model service is up.",
  },
} as const;

const EXPLANATIONS = new Map<string, { message: string; next: string }>(Object.entries(WORDS));

export function modelCallExplanation(reason: string | null | undefined) {
  return reason == null ? undefined : EXPLANATIONS.get(reason);
}

export function modelCallSentence(reason: string | null | undefined): string | undefined {
  const words = modelCallExplanation(reason);
  return words === undefined ? undefined : `${words.message} ${words.next}`;
}
