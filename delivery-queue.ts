type QueuedDelivery = {
  interactive: boolean;
  signal: AbortSignal;
  step: () => Promise<boolean>;
};

export function createDeliveryQueue(capacity: number) {
  const pending: QueuedDelivery[] = [];
  let running = false;

  async function drain() {
    running = true;
    try {
      while (pending.length > 0) {
        const interactive = pending.findIndex((job) => job.interactive);
        const [job] = pending.splice(Math.max(0, interactive), 1);
        // A batch yields between recipients so a waiting test can run next.
        if (!(await job.step()) && !job.signal.aborted) pending.unshift(job);
      }
    } finally {
      running = false;
    }
  }

  return function enqueue<T>(
    steps: AsyncGenerator<void, T, void>,
    signal: AbortSignal,
    interrupted: () => T,
    interactive = false,
  ): Promise<T> | undefined {
    if (signal.aborted) return Promise.resolve(interrupted());
    if (pending.length + Number(running) >= capacity) return undefined;

    return new Promise<T>((resolve, reject) => {
      const job: QueuedDelivery = {
        interactive,
        signal,
        async step() {
          try {
            const result = await steps.next();
            if (result.done) resolve(result.value);
            else if (!signal.aborted) return false;
          } catch (error) {
            reject(error);
          }
          signal.removeEventListener("abort", cancel);
          return true;
        },
      };

      function cancel() {
        const index = pending.indexOf(job);
        if (index >= 0) pending.splice(index, 1);
        resolve(interrupted());
      }

      signal.addEventListener("abort", cancel, { once: true });
      pending.push(job);
      if (!running) void drain();
    });
  };
}
