// Runs every job, `count` of them at a time. A job that throws stops none of the others; what it threw is thrown after them.
export const atOnce = async (count: number, jobs: readonly (() => Promise<void>)[]): Promise<void> => {
  const left = [...jobs];
  const take = async (): Promise<void> => {
    for (let job = left.shift(); job !== undefined; job = left.shift()) await job();
  };
  const ended = await Promise.allSettled(Array.from({ length: count }, take));
  for (const end of ended) if (end.status === 'rejected') throw end.reason;
};
