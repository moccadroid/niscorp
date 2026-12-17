import { describe, it, expect } from 'vitest';
import { countMechanism } from '../src/liveness';

describe('what a mechanism reports of itself', () => {
  it('counts a saved timer run for each interval the database was heard, and none while it was not', () => {
    let at = 0;
    const count = countMechanism(60_000, () => at);
    count.hearing(true);
    at = 150_000;
    count.hearing(false);
    at = 400_000;
    count.timerRun();
    count.hearing(true);
    count.hearing(true);
    at = 430_000;
    count.told();
    count.queried(2);
    expect(count.report()).toEqual({ told: 1, heard: 2, timerRuns: 1, timerRunsSaved: 3, queries: 2 });
  });
});
