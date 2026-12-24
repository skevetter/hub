/** Keeps one run's provider reaction updates in order. Runs do not wait for each other. */
export class ReactionQueue {
  private readonly tails = new Map<string, Promise<void>>();

  run(triggerRunId: string, work: () => Promise<void>): Promise<void> {
    const result = this.settled(triggerRunId).then(work);
    const tail: Promise<void> = result
      .catch(() => {})
      .then(() => {
        if (this.tails.get(triggerRunId) === tail) this.tails.delete(triggerRunId);
        return undefined;
      });
    this.tails.set(triggerRunId, tail);
    return result;
  }

  /** Resolves once the updates already queued for the run have finished, whatever their outcome. */
  settled(triggerRunId: string): Promise<void> {
    return this.tails.get(triggerRunId) ?? Promise.resolve();
  }
}
