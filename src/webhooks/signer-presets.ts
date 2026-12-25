import type { SecretSource, SignatureProfile } from "../auth/api-key-contract.js";

/** What the create form fills in for a known sender. A preset adds no behaviour of its own. */
export interface SignerPreset {
  id: string;
  label: string;
  profile: SignatureProfile;
  header?: string;
  prefix?: string;
  secretSource: SecretSource;
  /** Where the secret and the URL go on the sender's side. */
  hint: string;
}

export const SIGNATURE_PROFILE_LABELS: Record<SignatureProfile, string> = {
  github_sha256: "GitHub SHA-256",
  hmac_sha256_hex: "HMAC-SHA256 hex",
  shared_token: "Shared token",
  stripe: "Stripe",
  standard_webhooks: "Standard Webhooks",
};

export const DEFAULT_SIGNER_PRESET: SignerPreset = {
  id: "github",
  label: "GitHub",
  profile: "github_sha256",
  secretSource: "generated",
  hint: "In GitHub's webhook settings, set the payload URL, application/json and the secret.",
};

export const SIGNER_PRESETS: readonly SignerPreset[] = [
  DEFAULT_SIGNER_PRESET,
  {
    id: "gitlab",
    label: "GitLab (signing token)",
    profile: "standard_webhooks",
    secretSource: "provided",
    hint: "In GitLab's webhook settings, generate a signing token and paste it here.",
  },
  {
    id: "gitlab-token",
    label: "GitLab (secret token)",
    profile: "shared_token",
    header: "X-Gitlab-Token",
    secretSource: "generated",
    hint: "In GitLab's webhook settings, paste the secret into Secret token.",
  },
  {
    id: "sentry",
    label: "Sentry",
    profile: "hmac_sha256_hex",
    header: "Sentry-Hook-Signature",
    secretSource: "provided",
    hint: "Create a Sentry internal integration with this URL and paste its client secret here.",
  },
  {
    id: "linear",
    label: "Linear",
    profile: "hmac_sha256_hex",
    header: "Linear-Signature",
    secretSource: "provided",
    hint: "Create a webhook in Linear's API settings and paste its signing secret here.",
  },
  {
    id: "pagerduty",
    label: "PagerDuty",
    profile: "hmac_sha256_hex",
    header: "X-PagerDuty-Signature",
    prefix: "v1=",
    secretSource: "provided",
    hint: "PagerDuty returns the secret once, when you create the webhook subscription.",
  },
  {
    id: "gitea",
    label: "Gitea or Forgejo",
    profile: "hmac_sha256_hex",
    header: "X-Gitea-Signature",
    secretSource: "generated",
    hint: "In the repository's webhook settings, paste the URL and the secret.",
  },
  {
    id: "bitbucket",
    label: "Bitbucket",
    profile: "hmac_sha256_hex",
    header: "X-Hub-Signature",
    prefix: "sha256=",
    secretSource: "generated",
    hint: "In the repository's webhook settings, paste the URL and the secret.",
  },
  {
    id: "jira",
    label: "Jira",
    profile: "hmac_sha256_hex",
    header: "X-Hub-Signature",
    prefix: "sha256=",
    secretSource: "generated",
    hint: "In Jira's WebHooks settings, paste the URL and the secret.",
  },
  {
    id: "stripe",
    label: "Stripe",
    profile: "stripe",
    secretSource: "provided",
    hint: "Add the URL as a Stripe webhook endpoint and paste its signing secret here.",
  },
  {
    id: "standard-webhooks",
    label: "Standard Webhooks",
    profile: "standard_webhooks",
    secretSource: "provided",
    hint: "Paste the sender's whsec_ secret here.",
  },
  {
    id: "custom",
    label: "Custom",
    profile: "hmac_sha256_hex",
    header: "X-Signature",
    secretSource: "generated",
    hint: "Choose how the sender signs, then give it the URL and the secret.",
  },
];
