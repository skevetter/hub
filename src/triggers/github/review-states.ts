/** The states a submitted pull request review can have, as GitHub's webhooks spell them. */
export const REVIEW_STATES = ["approved", "changes_requested", "commented"] as const;
