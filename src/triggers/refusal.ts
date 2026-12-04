import { respondError, type Err } from "../contract/respond.js";
import { classifyFailure, respondWithFailure } from "../failures/index.js";

type Failure = Parameters<typeof respondWithFailure>;

const REFUSALS = new Set(["authentication", "forbidden", "notFound"]);

/** Like `respondWithFailure`, and marks an answer that withholds authorization. */
export function respondRefusing(
  error: unknown,
  context: Failure[1],
  messages: Failure[2],
  options?: Failure[3],
): Err {
  const answer = respondWithFailure(error, context, messages, options);
  return REFUSALS.has(classifyFailure(error))
    ? { ...respondError(answer.error), refused: true }
    : answer;
}
