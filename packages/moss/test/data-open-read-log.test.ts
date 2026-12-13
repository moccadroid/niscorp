import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { VexEvent } from '@niscorp/vex';
import { createOpenReadLog } from '../src/data/engine';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const failed = (fingerprint: string, code = 'scope_denied', message = 'refused'): VexEvent => ({ type: 'rows.error', fingerprint, code, message });

let lines: string[];

beforeEach(() => {
  vi.useFakeTimers();
  lines = [];
  vi.spyOn(console, 'error').mockImplementation((line: string) => void lines.push(line));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('an open read that could not be kept up to date', () => {
  it('is logged with its name and the code, and never with the error’s text', () => {
    const log = createOpenReadLog();
    log(failed('notes/mine', '22P02', 'invalid input syntax for type uuid: "ada@example.com"'));
    log({ type: 'rows.error', fingerprint: 'notes/mine', message: 'no member ada@example.com' });
    expect(lines).toEqual([
      '[moss/reads] an open read could not be kept up to date entry="notes/mine" code="22P02"',
      '[moss/reads] an open read could not be kept up to date entry="notes/mine"',
    ]);
  });

  it('is said once an hour, for however many people and whatever the text', () => {
    const log = createOpenReadLog();
    vi.advanceTimersByTime(59 * MINUTE);
    for (let at = 0; at < HOUR; at += MINUTE) {
      for (let person = 0; person < 5; person += 1) log(failed('notes/mine', 'E_MEMBER', `no member ${person} at ${at}`));
      vi.advanceTimersByTime(MINUTE);
    }
    expect(lines).toHaveLength(1);
    log(failed('notes/mine', 'E_MEMBER'));
    expect(lines).toHaveLength(2);
  });

  it('another read, or another code, is a line of its own, and what is no failure is none', () => {
    const log = createOpenReadLog();
    log(failed('notes/mine'));
    log(failed('notes/all'));
    log(failed('notes/all', '57P01'));
    log({ type: 'rows.evict', reason: 'capacity', bytes: 10 });
    expect(lines).toHaveLength(3);
  });
});
