import { describe, it, expect, vi } from 'vitest';
import { createMemoryStore, createTide } from '../src/index';
import type { EffectRegistry, Mutation, QuerySpec, ReflexInput, Row, TableName, Tide, TideConfig, TideStore, TideTables, TransformFn, Where } from '../src/index';
import { testTransform, utc } from './support';

const vienna = 'Europe/Vienna';
const T0 = utc('2026-03-01T00:00:00Z');

type Harness = {
  tide: Tide;
  store: ReturnType<typeof createMemoryStore>;
  calls: { name: string; input: unknown; taskKey: string }[];
};

const harness = async (
  reflexes: readonly ReflexInput[],
  effects: EffectRegistry,
  extra?: Partial<TideConfig> & { armedAt?: number },
): Promise<Harness> => {
  const store = createMemoryStore();
  const calls: Harness['calls'] = [];
  const traced: EffectRegistry = Object.fromEntries(
    Object.entries(effects).map(([name, handler]) => [
      name,
      {
        ...handler,
        run: (input: unknown, ctx: Parameters<typeof handler.run>[1]) => {
          calls.push({ name, input, taskKey: ctx.taskKey });
          return handler.run(input, ctx);
        },
      },
    ]),
  );
  const tide = createTide({ store, transform: testTransform, effects: traced, ...extra });
  await tide.load(reflexes, { at: extra?.armedAt ?? T0 });
  return { tide, store, calls };
};

const noop = { run: () => ({ ok: true }) };

describe('the clock', () => {
  const daily: ReflexInput = {
    id: 'sweep.daily',
    intent: 'Run every night at 03:00 Vienna.',
    on: { clock: { every: 'day', at: '03:00', tz: vienna } },
    effect: { name: 'work' },
  };

  it('materializes an occurrence, fans out, and executes', async () => {
    const { tide, calls } = await harness([daily], { work: noop });
    const report = await tide.advance({ now: utc('2026-03-01T05:00:00Z') });

    expect(report.materialized).toBe(1);
    expect(report.tasksCreated).toBe(1);
    expect(report.succeeded).toBe(1);
    expect(calls).toHaveLength(1);

    const firings = await tide.ledger.runs();
    expect(firings[0]?.occurrence).toBe('2026-03-01');
    expect(firings[0]?.state).toBe('settled');
  });

  it('is idempotent — a second tick over the same occurrence does nothing', async () => {
    const { tide, calls } = await harness([daily], { work: noop });
    await tide.advance({ now: utc('2026-03-01T05:00:00Z') });
    await tide.advance({ now: utc('2026-03-01T06:00:00Z') });
    await tide.advance({ now: utc('2026-03-01T07:00:00Z') });
    expect(calls).toHaveLength(1);
  });

  it('records the version the firing ran under', async () => {
    const { tide } = await harness([daily], { work: noop });
    await tide.advance({ now: utc('2026-03-01T05:00:00Z') });
    const [firing] = await tide.ledger.runs();
    expect(firing?.version).toMatch(/^v_[0-9a-f]{16}$/);
  });
});

describe('catch-up', () => {
  const after = (catchUp: 'run' | 'skip' | 'latest'): ReflexInput => ({
    id: `nightly.${catchUp}`,
    intent: 'Nightly.',
    on: { clock: { every: 'day', at: '03:00', tz: vienna } },
    effect: { name: 'work' },
    policy: { catchUp, overlap: 'allow' },
  });

  // Four days of downtime, then one tick 30 minutes after the day's 03:00 local run.
  const downtime = utc('2026-03-05T02:30:00Z');

  it('`run` fires every missed occurrence', async () => {
    const { tide, calls } = await harness([after('run')], { work: noop });
    const report = await tide.advance({ now: downtime, limit: 50 });
    expect(report.materialized).toBe(5);
    expect(calls).toHaveLength(5);
  });

  it('`run` under the default `overlap: skip` fires the oldest and records the rest as overlap skips', async () => {
    const skips: string[] = [];
    const { tide, calls } = await harness([{ ...after('run'), policy: { catchUp: 'run' } }], { work: noop }, {
      onEvent: (event) => {
        if (event.type === 'run.skipped') skips.push(event.reason);
      },
    });
    const report = await tide.advance({ now: downtime, limit: 50 });
    expect(report.materialized).toBe(1);
    expect(report.skippedOccurrences).toBe(0);
    expect(calls).toHaveLength(1);
    const runs = await tide.ledger.runs();
    const occurrences = runs.map((firing) => firing.occurrence ?? '').sort();
    const skipped = runs.filter((firing) => firing.state === 'skipped');
    expect(skipped).toHaveLength(4);
    expect(skipped.every((firing) => firing.note?.includes('overlap') === true)).toBe(true);
    expect(runs.find((firing) => firing.state !== 'skipped')?.occurrence).toBe(occurrences[0]);
    expect(skips).toEqual(['overlap', 'overlap', 'overlap', 'overlap']);
  });

  it('`latest` fires only the most recent, and records the rest as skipped', async () => {
    const { tide, calls } = await harness([after('latest')], { work: noop });
    const report = await tide.advance({ now: downtime, limit: 50 });
    expect(report.materialized).toBe(1);
    expect(report.skippedOccurrences).toBe(4);
    expect(calls).toHaveLength(1);
    const skipped = (await tide.ledger.runs()).filter((firing) => firing.state === 'skipped');
    expect(skipped).toHaveLength(4);
    expect(skipped[0]?.note).toContain('catchUp: latest');
  });

  it('`skip` drops what is late and keeps what is on time', async () => {
    const { tide, calls } = await harness([after('skip')], { work: noop });
    const report = await tide.advance({ now: downtime, limit: 50 });
    // Only 2026-03-05 03:00 local (02:00Z) is inside the default one-hour lateness window.
    expect(report.materialized).toBe(1);
    expect(report.skippedOccurrences).toBe(4);
    expect(calls).toHaveLength(1);
  });
});

describe('selection and fan-out', () => {
  const perMember: ReflexInput = {
    id: 'billing.charge',
    intent: 'Charge every due subscription.',
    on: { clock: { every: 'month', on: 1, at: '03:00', tz: vienna } },
    select: { query: { table: 'due' }, mode: 'each', unitKey: 'member_id' },
    effect: { name: 'charge', input: { member: { $ref: '$.row.member_id' } } },
  };

  const rows: Row[] = [{ member_id: 'm1' }, { member_id: 'm2' }, { member_id: 'm3' }];

  it('mints one task per row and carries the row into the template', async () => {
    const { tide, calls } = await harness([perMember], { charge: noop }, { select: () => rows });
    const report = await tide.advance({ now: utc('2026-03-01T05:00:00Z') });
    expect(report.tasksCreated).toBe(3);
    expect(calls.map((call) => call.input)).toEqual([{ member: 'm1' }, { member: 'm2' }, { member: 'm3' }]);
  });

  it('survives partial failure — 237 fails, its neighbours do not', async () => {
    const { tide } = await harness(
      [perMember],
      {
        charge: {
          run: (input: unknown) => {
            if ((input as { member: string }).member === 'm2') throw new Error('gateway 500');
            return { ok: true };
          },
        },
      },
      { select: () => rows },
    );
    const report = await tide.advance({ now: utc('2026-03-01T05:00:00Z') });
    expect(report.succeeded).toBe(2);
    expect(report.retrying).toBe(1);
    const done = await tide.ledger.tasks({ state: 'done' });
    expect(done.map((task) => task.unit).sort()).toEqual(['m1', 'm3']);
  });

  it('treats zero rows as an ordinary outcome', async () => {
    const { tide } = await harness([perMember], { charge: noop }, { select: () => [] });
    const report = await tide.advance({ now: utc('2026-03-01T05:00:00Z') });
    expect(report.tasksCreated).toBe(0);
    const [firing] = await tide.ledger.runs();
    expect(firing?.state).toBe('settled');
    expect(firing?.total).toBe(0);
  });

  it('fails the firing loudly on a duplicate unit key', async () => {
    const { tide } = await harness([perMember], { charge: noop }, { select: () => [{ member_id: 'm1' }, { member_id: 'm1' }] });
    await tide.advance({ now: utc('2026-03-01T05:00:00Z') });
    const [firing] = await tide.ledger.runs();
    expect(firing?.state).toBe('skipped');
    expect(firing?.note).toContain('duplicate unit key');
  });

  it('batch mode pins the whole result into one task', async () => {
    const digest: ReflexInput = {
      ...perMember,
      id: 'billing.digest',
      select: { query: { table: 'due' }, mode: 'batch' },
      effect: { name: 'charge', input: { count: { $length: { $ref: '$.rows' } } } },
    };
    const { tide, calls } = await harness([digest], { charge: noop }, { select: () => rows });
    await tide.advance({ now: utc('2026-03-01T05:00:00Z') });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toEqual({ count: 3 });
  });
});

describe('idempotency and the task key', () => {
  it('hands the handler a stable key it can pass downstream', async () => {
    const reflex: ReflexInput = {
      id: 'pay.run',
      intent: 'Charge.',
      on: { clock: { every: 'month', on: 1, at: '03:00', tz: vienna } },
      select: { query: {}, mode: 'each', unitKey: 'id' },
      effect: { name: 'charge' },
    };
    const { tide, calls } = await harness([reflex], { charge: noop }, { select: () => [{ id: 'a' }] });
    await tide.advance({ now: utc('2026-03-01T05:00:00Z') });
    expect(calls[0]?.taskKey).toBe('pay.run:occurrence:2026-03:a');
  });
});

describe('retry is a calling convention', () => {
  const flaky = (failures: number): EffectRegistry => {
    let seen = 0;
    return {
      work: {
        run: () => {
          seen += 1;
          if (seen <= failures) throw new Error('transient');
          return { ok: true, attempts: seen };
        },
      },
    };
  };

  const reflex: ReflexInput = {
    id: 'retryable',
    intent: 'Retries on throw.',
    on: { manual: {} },
    effect: { name: 'work' },
    policy: { retry: { max: 2, backoff: 'fixed', baseMs: 1_000 }, overlap: 'allow' },
  };

  it('a throw retries on backoff and eventually succeeds', async () => {
    const { tide } = await harness([reflex], flaky(1));
    await tide.fire('retryable', { now: T0 });
    const first = await tide.advance({ now: T0 });
    expect(first.retrying).toBe(1);

    expect((await tide.advance({ now: T0 + 500 })).executed).toBe(0);

    const second = await tide.advance({ now: T0 + 1_500 });
    expect(second.succeeded).toBe(1);
  });

  it('a bounded retry parks the task in a terminal, visible state', async () => {
    const { tide } = await harness([reflex], flaky(99));
    await tide.fire('retryable', { now: T0 });
    await tide.advance({ now: T0 });
    await tide.advance({ now: T0 + 2_000 });
    await tide.advance({ now: T0 + 4_000 });
    const failed = await tide.ledger.tasks({ state: 'failed' });
    expect(failed).toHaveLength(1);
    expect(failed[0]?.error).toBe('transient');
    expect(failed[0]?.attempt).toBe(3);
  });

  it('a RETURN is done, however unhappy the outcome', async () => {
    const { tide } = await harness([reflex], { work: { run: () => ({ status: 'declined' }) } });
    await tide.fire('retryable', { now: T0 });
    const report = await tide.advance({ now: T0 });
    expect(report.succeeded).toBe(1);
    expect(report.retrying).toBe(0);
    const [task] = await tide.ledger.tasks();
    expect(task?.output).toEqual({ status: 'declined' });
  });

  it('a timeout is a failed attempt, and the human verb reopens it', async () => {
    const { tide } = await harness(
      [{ ...reflex, policy: { retry: { max: 0, backoff: 'fixed', baseMs: 1 }, timeoutMs: 5, overlap: 'allow' } }],
      { work: { run: () => new Promise(() => undefined) } },
    );
    await tide.fire('retryable', { now: T0 });
    await tide.advance({ now: T0 });
    const [failed] = await tide.ledger.tasks({ state: 'failed' });
    expect(failed?.error).toContain('timed out');

    expect(await tide.retry(failed?.id ?? '', T0 + 10)).toBe(true);
    expect((await tide.ledger.task(failed?.id ?? ''))?.state).toBe('pending');
  });
});

describe('overlap and order', () => {
  it('`skip` refuses to start while the previous firing is unsettled', async () => {
    const reflex: ReflexInput = {
      id: 'long.run',
      intent: 'Slow.',
      on: { manual: {} },
      effect: { name: 'work' },
      policy: { overlap: 'skip', retry: { max: 9, backoff: 'fixed', baseMs: 60_000 } },
    };
    const { tide } = await harness([reflex], { work: { run: () => { throw new Error('still going'); } } });
    await tide.fire('long.run', { now: T0 });
    await tide.advance({ now: T0 });

    await tide.fire('long.run', { now: T0 + 1_000 });
    await tide.advance({ now: T0 + 1_000 });

    const skipped = (await tide.ledger.runs()).filter((firing) => firing.state === 'skipped');
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.note).toContain('overlap');
  });
});

describe('facts', () => {
  const onWrite: ReflexInput = {
    id: 'receipt.send',
    intent: 'Send a receipt when a payment is recorded.',
    on: { fact: { entity: 'payments', op: 'insert' } },
    effect: { name: 'mail', input: { invoice: { $ref: '$.fact.row.invoice_id' } } },
  };

  it('a write fact wakes a reflex and carries its row', async () => {
    const { tide, calls } = await harness([onWrite], { mail: noop });
    await tide.ingest({ kind: 'write', entity: 'payments', op: 'insert', row: { invoice_id: 'inv_1' }, at: T0 });
    const report = await tide.advance({ now: T0 });
    expect(report.factsMatched).toBe(1);
    expect(calls[0]?.input).toEqual({ invoice: 'inv_1' });
  });

  it('a fact reaches the transform with no key holding undefined', async () => {
    const sources: Row[] = [];
    const watched: TransformFn = (config, source) => {
      sources.push(source);
      return testTransform(config, source);
    };
    const { tide } = await harness([onWrite], { mail: noop }, { transform: watched });
    await tide.ingest({ kind: 'write', entity: 'payments', op: 'insert', row: { invoice_id: 'inv_1' }, at: T0 });
    await tide.advance({ now: T0 });

    const holdsUndefined = (value: unknown): boolean =>
      value !== null && typeof value === 'object' && Object.values(value).some((inner) => inner === undefined || holdsUndefined(inner));
    expect(sources.length).toBeGreaterThan(0);
    expect(sources.some(holdsUndefined)).toBe(false);
  });

  describe('storeUnwatchedWrites: false', () => {
    it('keeps a write something watches, and drops one nothing does', async () => {
      const { tide } = await harness([onWrite], { mail: noop }, { storeUnwatchedWrites: false });

      expect(await tide.ingest({ kind: 'write', entity: 'payments', op: 'insert', row: { invoice_id: 'inv_1' }, at: T0 })).toBeDefined();
      expect(await tide.ingest({ kind: 'write', entity: 'notes', op: 'insert', row: {}, at: T0 })).toBeUndefined();
      expect(await tide.ingest({ kind: 'write', entity: 'payments', op: 'update', row: {}, at: T0 })).toBeUndefined();

      expect(await tide.ledger.facts()).toHaveLength(1);
      const report = await tide.advance({ now: T0 });
      expect(report.factsMatched).toBe(1);
    });

    it('still keeps everything that is not a write', async () => {
      const { tide } = await harness([onWrite], { mail: noop }, { storeUnwatchedWrites: false });
      expect(await tide.ingest({ kind: 'signal', name: 'nobody-listens', at: T0 })).toBeDefined();
    });

    it('drops nothing while no reflexes are loaded', async () => {
      const { tide } = await harness([], { mail: noop }, { storeUnwatchedWrites: false });
      expect(await tide.ingest({ kind: 'write', entity: 'notes', op: 'insert', row: {}, at: T0 })).toBeDefined();
    });
  });

  it('ops are distinct stimuli — an update does not wake an insert reflex', async () => {
    const { tide, calls } = await harness([onWrite], { mail: noop });
    await tide.ingest({ kind: 'write', entity: 'payments', op: 'update', row: { invoice_id: 'inv_1' }, at: T0 });
    await tide.advance({ now: T0 });
    expect(calls).toHaveLength(0);
  });

  it('drops a duplicate provider event silently', async () => {
    const { tide } = await harness(
      [{ ...onWrite, id: 'stripe.handle', on: { fact: { signal: 'stripe' } } }],
      { mail: noop },
    );
    await tide.ingest({ kind: 'signal', name: 'stripe', dedupeKey: 'evt_1', payload: {}, at: T0 });
    const second = await tide.ingest({ kind: 'signal', name: 'stripe', dedupeKey: 'evt_1', payload: {}, at: T0 });
    expect(second).toBeUndefined();
    expect((await tide.advance({ now: T0 })).executed).toBe(1);
  });

  it('never retro-fires: a fact older than the arming is not matched', async () => {
    const { tide, calls } = await harness([onWrite], { mail: noop }, { armedAt: T0 });
    await tide.ingest({ kind: 'write', entity: 'payments', op: 'insert', row: { invoice_id: 'old' }, at: T0 - 1 });
    await tide.ingest({ kind: 'write', entity: 'payments', op: 'insert', row: { invoice_id: 'new' }, at: T0 });
    await tide.advance({ now: T0 });
    expect(calls.map((call) => call.input)).toEqual([{ invoice: 'new' }]);
  });

  it('a `when` that throws is a recorded no-match, not a crashed tick', async () => {
    const { tide, calls } = await harness(
      [{ ...onWrite, when: { $throw: 'bad template' } }],
      { mail: noop },
    );
    await tide.ingest({ kind: 'write', entity: 'payments', op: 'insert', row: {}, at: T0 });
    const report = await tide.advance({ now: T0 });
    expect(report.factsMatched).toBe(0);
    expect(calls).toHaveLength(0);
    const [fact] = await tide.ledger.facts();
    expect(fact).toBeDefined();
  });

  it('one fact wakes every reflex watching it', async () => {
    const { tide, calls } = await harness(
      [onWrite, { ...onWrite, id: 'ledger.post', effect: { name: 'mail', input: { posted: true } } }],
      { mail: noop },
    );
    await tide.ingest({ kind: 'write', entity: 'payments', op: 'insert', row: { invoice_id: 'inv_9' }, at: T0 });
    await tide.advance({ now: T0 });
    expect(calls).toHaveLength(2);
  });

  it('a delayed fact waits for its notBefore', async () => {
    const { tide, calls } = await harness([onWrite], { mail: noop });
    await tide.ingest({
      kind: 'write',
      entity: 'payments',
      op: 'insert',
      row: { invoice_id: 'later' },
      at: T0,
      notBefore: T0 + 86_400_000,
    });
    await tide.advance({ now: T0 });
    expect(calls).toHaveLength(0);
    await tide.advance({ now: T0 + 86_400_001 });
    expect(calls).toHaveLength(1);
  });
});

describe('chains', () => {
  it('an emitted fact continues the flow, and the ledger records the cause', async () => {
    const first: ReflexInput = {
      id: 'charge',
      intent: 'Charge, then record the outcome.',
      on: { manual: {} },
      effect: { name: 'charge' },
    };
    const second: ReflexInput = {
      id: 'mark-paid',
      intent: 'Mark paid when a charge succeeds.',
      on: { fact: { entity: 'charge_attempts' } },
      when: { $eq: [{ $ref: '$.fact.row.status' }, 'succeeded'] },
      effect: { name: 'mark' },
    };

    const { tide, calls } = await harness([first, second], {
      charge: {
        writes: ['charge_attempts'],
        run: (_input: unknown, ctx) => {
          ctx.emit({ kind: 'write', entity: 'charge_attempts', op: 'insert', row: { status: 'succeeded' }, at: ctx.now });
          return { status: 'succeeded' };
        },
      },
      mark: noop,
    });

    await tide.fire('charge', { now: T0 });
    await tide.advance({ now: T0 });
    expect(calls.map((call) => call.name)).toEqual(['charge']);

    await tide.advance({ now: T0 + 1_000 });
    expect(calls.map((call) => call.name)).toEqual(['charge', 'mark']);

    const facts = await tide.ledger.facts();
    const emitted = facts.find((fact) => fact.entity === 'charge_attempts');
    expect(emitted?.cause).toMatch(/^task:/);
    expect(emitted?.depth).toBe(1);
  });

  it('a throwing handler does not mint its emitted facts', async () => {
    const reflex: ReflexInput = {
      id: 'emitter',
      intent: 'Emits then throws.',
      on: { manual: {} },
      effect: { name: 'work' },
      policy: { retry: { max: 0, backoff: 'fixed', baseMs: 1 } },
    };
    const { tide } = await harness([reflex], {
      work: {
        run: (_input: unknown, ctx) => {
          ctx.emit({ kind: 'write', entity: 'orders', op: 'insert', row: {}, at: ctx.now });
          throw new Error('failed after emitting');
        },
      },
    });
    await tide.fire('emitter', { now: T0 });
    await tide.advance({ now: T0 });
    const orders = (await tide.ledger.facts()).filter((fact) => fact.entity === 'orders');
    expect(orders).toHaveLength(0);
  });
});

describe('fan-in', () => {
  it('a settled firing mints a fact carrying its stats', async () => {
    const run: ReflexInput = {
      id: 'billing.run',
      intent: 'Charge each member.',
      on: { manual: {} },
      select: { query: {}, mode: 'each', unitKey: 'id' },
      effect: { name: 'charge' },
    };
    const digest: ReflexInput = {
      id: 'billing.digest',
      intent: 'One summary once the run settles.',
      on: { fact: { run: 'billing.run' } },
      effect: { name: 'mail', input: { failed: { $ref: '$.fact.stats.failed' }, total: { $ref: '$.fact.stats.total' } } },
    };

    const { tide, calls } = await harness(
      [run, digest],
      {
        charge: {
          run: (_input: unknown, ctx) => {
            if (ctx.taskKey.endsWith('b')) throw new Error('declined hard');
            return { ok: true };
          },
        },
        mail: noop,
      },
      { select: () => [{ id: 'a' }, { id: 'b' }, { id: 'c' }] },
    );

    await tide.fire('billing.run', { now: T0 });
    await tide.advance({ now: T0 });
    expect(calls.filter((call) => call.name === 'mail')).toHaveLength(0);

    for (let step = 1; step <= 5; step += 1) await tide.advance({ now: T0 + step * 600_000 });

    const mails = calls.filter((call) => call.name === 'mail');
    expect(mails).toHaveLength(1);
    expect(mails[0]?.input).toEqual({ failed: 1, total: 3 });
  });

  it('a zero-task firing still settles and still mints its fact', async () => {
    const run: ReflexInput = {
      id: 'empty.run',
      intent: 'Nothing due.',
      on: { manual: {} },
      select: { query: {}, mode: 'each', unitKey: 'id' },
      effect: { name: 'charge' },
    };
    const digest: ReflexInput = {
      id: 'empty.digest',
      intent: 'Report even an empty run.',
      on: { fact: { run: 'empty.run' } },
      effect: { name: 'mail', input: { total: { $ref: '$.fact.stats.total' } } },
    };
    const { tide, calls } = await harness([run, digest], { charge: noop, mail: noop }, { select: () => [] });
    await tide.fire('empty.run', { now: T0 });
    await tide.advance({ now: T0 });
    await tide.advance({ now: T0 + 1_000 });
    expect(calls.filter((call) => call.name === 'mail')[0]?.input).toEqual({ total: 0 });
  });
});

describe('a write fact carries its row', () => {
  const reflex: ReflexInput = {
    id: 'orders.watch',
    intent: 'Watch a table the host writes.',
    on: { fact: { entity: 'orders', op: 'insert' } },
    effect: { name: 'work', input: { seq: { $ref: '$.row.seq' } } },
  };

  it('fans out over the carried row without a selection, once', async () => {
    const { tide, calls } = await harness([reflex], { work: noop }, {});
    await tide.ingest({ kind: 'write', entity: 'orders', op: 'insert', row: { seq: 3 }, at: T0 + 1 });
    await tide.advance({ now: T0 + 2 });
    await tide.advance({ now: T0 + 3 });
    expect(calls.map((call) => call.input)).toEqual([{ seq: 3 }]);

    await tide.advance({ now: T0 + 200_000 });
    expect(calls).toHaveLength(1);
  });

  it('an op-narrowed watcher ignores the other ops', async () => {
    const { tide, calls } = await harness([reflex], { work: noop }, {});
    await tide.ingest({ kind: 'write', entity: 'orders', op: 'update', row: { seq: 9 }, at: T0 + 1 });
    await tide.advance({ now: T0 + 2 });
    await tide.advance({ now: T0 + 3 });
    expect(calls).toHaveLength(0);
  });
});

describe('the chain ceiling', () => {
  it('parks a fact whose cause chain runs away', async () => {
    // Guarded (a `when` is present), so load allows it; this guard always says yes.
    const loop: ReflexInput = {
      id: 'loop',
      intent: 'Re-emits itself forever — the divergent case.',
      on: { fact: { entity: 'ping' } },
      when: { $not: false },
      effect: { name: 'echo' },
    };
    const { tide } = await harness(
      [loop],
      {
        echo: {
          writes: ['ping'],
          run: (_input: unknown, ctx) => {
            ctx.emit({ kind: 'write', entity: 'ping', op: 'insert', row: {}, at: ctx.now });
            return { ok: true };
          },
        },
      },
      { maxChainDepth: 3 },
    );

    await tide.ingest({ kind: 'write', entity: 'ping', op: 'insert', row: {}, at: T0 });
    let parked = 0;
    for (let step = 0; step < 10; step += 1) parked += (await tide.advance({ now: T0 + step * 1_000 })).parked;
    expect(parked).toBeGreaterThan(0);

    const stuck = (await tide.ledger.facts()).filter((fact) => fact.parked !== undefined);
    expect(stuck.length).toBeGreaterThan(0);
    expect(stuck[0]?.parked).toContain('maxChainDepth');
  });
});

describe('the breadth ceiling', () => {
  const split: ReflexInput = { id: 'split', intent: 'Each ping writes two more.', on: { fact: { entity: 'ping' } }, when: { $not: false }, effect: { name: 'split' } };
  const splitting: EffectRegistry = {
    split: {
      writes: ['ping'],
      run: (_input: unknown, ctx) => {
        for (let i = 0; i < 2; i += 1) ctx.emit({ kind: 'write', entity: 'ping', op: 'insert', row: { i }, at: ctx.now });
        return { ok: true };
      },
    },
  };

  it('parks what a chain mints past maxChainFacts, counted on its root', async () => {
    const { tide, calls } = await harness([split], splitting, { maxChainDepth: 12, maxChainFacts: 50 });
    await tide.ingest({ kind: 'write', entity: 'ping', op: 'insert', row: {}, at: T0 });
    for (let step = 0; step < 40; step += 1) await tide.advance({ now: T0 + step * 1_000 });

    const facts = await tide.ledger.facts();
    const root = facts.find((fact) => fact.root === undefined);
    expect(root?.descendants).toBeGreaterThan(50);
    expect(facts.filter((fact) => fact.parked?.includes('maxChainFacts')).length).toBeGreaterThan(0);
    expect(calls.length).toBeLessThanOrEqual(51);
  });

  it('a second root has its own budget', async () => {
    const { tide } = await harness([split], splitting, { maxChainDepth: 12, maxChainFacts: 50 });
    await tide.ingest({ kind: 'write', entity: 'ping', op: 'insert', row: { n: 1 }, at: T0 });
    await tide.ingest({ kind: 'write', entity: 'ping', op: 'insert', row: { n: 2 }, at: T0 });
    for (let step = 0; step < 40; step += 1) await tide.advance({ now: T0 + step * 1_000 });
    const roots = (await tide.ledger.facts()).filter((fact) => fact.root === undefined);
    expect(roots).toHaveLength(2);
    for (const root of roots) expect(root.descendants).toBeGreaterThan(50);
  });
});

describe('arming', () => {
  const nightly: ReflexInput = {
    id: 'nightly',
    intent: 'Nightly.',
    on: { clock: { every: 'day', at: '03:00', tz: vienna } },
    effect: { name: 'work' },
    enabled: false,
  };

  it('a disarmed reflex does not trigger, but can still be fired by hand', async () => {
    const { tide, calls } = await harness([nightly], { work: noop });
    await tide.advance({ now: utc('2026-03-02T05:00:00Z') });
    expect(calls).toHaveLength(0);

    await tide.fire('nightly', { now: T0, by: 'ada' });
    await tide.advance({ now: T0 });
    expect(calls).toHaveLength(1);

    await tide.load([{ ...nightly, enabled: true }], { at: T0 });
    await tide.advance({ now: utc('2026-03-03T05:00:00Z') });
    expect(calls.length).toBeGreaterThan(1);
  });

  it('re-arming after a pause does not replay the pause', async () => {
    const { tide, calls } = await harness([nightly], { work: noop });
    for (let day = 2; day <= 9; day += 1) await tide.advance({ now: utc(`2026-03-0${day}T05:00:00Z`) });
    expect(calls).toHaveLength(0);

    await tide.load([{ ...nightly, enabled: true }], { at: utc('2026-03-09T05:00:00Z') });
    await tide.advance({ now: utc('2026-03-10T05:00:00Z') });
    expect(calls).toHaveLength(1);
  });
});

describe('a clock’s bookmark', () => {
  const daily: ReflexInput = { id: 'daily', intent: 'Daily.', on: { clock: { every: 'day', at: '03:00', tz: vienna } }, effect: { name: 'work' } };
  const weekly: ReflexInput = { ...daily, on: { clock: { every: 'week', on: 'mon', at: '03:00', tz: vienna } } };

  const counted = (inner: TideStore = createMemoryStore()) => {
    const state = { reads: 0, writes: 0 };
    const store: TideStore = {
      ...inner,
      query: async <T extends TableName>(spec: QuerySpec<T>) => {
        if (spec.table === 'state') state.reads += 1;
        return inner.query(spec);
      },
      cas: async <T extends TableName>(table: T, id: string, expect: Where<TideTables[T]>, set: Mutation<TideTables[T]>) => {
        if (table === 'state') state.writes += 1;
        return inner.cas(table, id, expect, set);
      },
      appendIfAbsent: async <T extends TableName>(table: T, row: Omit<TideTables[T], 'id'> & { id?: string }) => {
        if (table === 'state') state.writes += 1;
        return inner.appendIfAbsent(table, row);
      },
    };
    return { store, state };
  };

  const engineOn = async (store: TideStore, reflexes: readonly ReflexInput[]) => {
    const calls: unknown[] = [];
    const tide = createTide({ store, transform: testTransform, effects: { work: { run: (input) => (calls.push(input), { ok: true }) } } });
    await tide.load(reflexes);
    return { tide, calls };
  };

  it('an advance with nothing due reads the states once and writes none', async () => {
    const { store, state } = counted();
    const { tide } = await engineOn(store, [daily, { ...daily, id: 'other' }, { ...weekly, id: 'weekly' }]);
    await tide.advance({ now: utc('2026-03-02T04:00:00Z') });
    const before = { ...state };
    for (const hour of ['05', '06', '07', '08']) await tide.advance({ now: utc(`2026-03-02T${hour}:00:00Z`) });
    expect(state.writes - before.writes).toBe(0);
    expect(state.reads - before.reads).toBe(4);
    expect(await tide.nextDue(utc('2026-03-02T08:00:00Z'))).toBe(utc('2026-03-03T02:00:00Z'));
  });

  it('a clock whose schedule changed while the app was down starts from the first advance, not its last occurrence', async () => {
    const store = createMemoryStore();
    const first = await engineOn(store, [weekly]);
    await first.tide.advance({ now: utc('2026-03-02T01:30:00Z') });
    await first.tide.advance({ now: utc('2026-03-02T02:30:00Z') });
    expect(first.calls).toHaveLength(1);
    const second = await engineOn(store, [daily]);
    await second.tide.advance({ now: utc('2026-03-05T12:00:00Z') });
    expect(second.calls).toHaveLength(0);
    await second.tide.advance({ now: utc('2026-03-06T03:00:00Z') });
    expect(second.calls).toHaveLength(1);
  });

  it('a reflex turned back on while the app was down does not replay its pause', async () => {
    const store = createMemoryStore();
    const paused = await engineOn(store, [{ ...daily, enabled: false }]);
    for (const day of ['02', '03']) await paused.tide.advance({ now: utc(`2026-03-${day}T12:00:00Z`) });
    const on = await engineOn(store, [daily]);
    await on.tide.advance({ now: utc('2026-03-09T12:00:00Z') });
    expect(on.calls).toHaveLength(0);
    await on.tide.advance({ now: utc('2026-03-10T03:00:00Z') });
    expect(on.calls).toHaveLength(1);
  });

  it('a clock taken out of a reflex and put back does not replay the days it had none', async () => {
    const calls: unknown[] = [];
    const tide = createTide({ store: createMemoryStore(), transform: testTransform, effects: { work: { run: (input) => (calls.push(input), { ok: true }) } } });
    await tide.load([daily], { at: utc('2026-03-02T00:00:00Z') });
    await tide.advance({ now: utc('2026-03-02T04:00:00Z') });
    expect(calls).toHaveLength(1);
    await tide.load([{ ...daily, on: { manual: {} } }], { at: utc('2026-03-02T12:00:00Z') });
    await tide.advance({ now: utc('2026-03-05T12:00:00Z') });
    await tide.load([daily], { at: utc('2026-03-05T12:00:00Z') });
    await tide.advance({ now: utc('2026-03-05T13:00:00Z') });
    expect(calls).toHaveLength(1);
    await tide.advance({ now: utc('2026-03-06T03:00:00Z') });
    expect(calls).toHaveLength(2);
  });

  it('a clock changed by a load with `at` starts there, though the first advance comes later', async () => {
    const calls: unknown[] = [];
    const tide = createTide({ store: createMemoryStore(), transform: testTransform, effects: { work: { run: (input) => (calls.push(input), { ok: true }) } } });
    await tide.load([weekly], { at: utc('2026-03-02T00:00:00Z') });
    await tide.advance({ now: utc('2026-03-02T04:00:00Z') });
    expect(calls).toHaveLength(1);
    await tide.load([daily], { at: utc('2026-03-06T01:00:00Z') });
    await tide.load([daily], { at: utc('2026-03-06T02:30:00Z') });
    await tide.advance({ now: utc('2026-03-06T03:00:00Z') });
    expect(calls).toHaveLength(2);
  });

  it('an advance that runs while a load changes a clock does not move its start', async () => {
    const inner = createMemoryStore();
    let gate: Promise<void> | undefined;
    let release = (): void => {};
    let stateReads = 0;
    const store: TideStore = {
      ...inner,
      query: async <T extends TableName>(spec: QuerySpec<T>) => {
        if (spec.table === 'state' && gate !== undefined && ++stateReads === 2) await gate;
        return inner.query(spec);
      },
    };
    const calls: unknown[] = [];
    const tide = createTide({ store, transform: testTransform, effects: { work: { run: (input) => (calls.push(input), { ok: true }) }, rest: { run: () => ({ ok: true }) } } });
    const other: ReflexInput = { ...daily, id: 'other', effect: { name: 'rest' } };
    await tide.load([weekly, other], { at: utc('2026-03-02T00:00:00Z') });
    await tide.advance({ now: utc('2026-03-02T04:00:00Z') });
    const before = calls.length;
    gate = new Promise((resolve) => (release = resolve));
    const loading = tide.load([daily, other], { at: utc('2026-03-06T01:00:00Z') });
    await vi.waitFor(() => expect(stateReads).toBe(2));
    const advancing = tide.advance({ now: utc('2026-03-06T01:30:00Z') });
    release();
    await Promise.all([loading, advancing]);
    await tide.advance({ now: utc('2026-03-06T03:00:00Z') });
    expect(calls.length - before).toBe(1);
  });

  it('a reflex that enters the set while an advance reads the bookmarks does not replay the time it was out', async () => {
    const inner = createMemoryStore();
    let gate: Promise<void> | undefined;
    let release = (): void => {};
    let stalled = false;
    const store: TideStore = {
      ...inner,
      query: async <T extends TableName>(spec: QuerySpec<T>) => {
        if (spec.table === 'state' && gate !== undefined && !stalled) {
          stalled = true;
          await gate;
        }
        return inner.query(spec);
      },
    };
    const calls: unknown[] = [];
    const tide = createTide({ store, transform: testTransform, effects: { work: { run: (input) => (calls.push(input), { ok: true }) }, rest: { run: () => ({ ok: true }) } } });
    const other: ReflexInput = { ...daily, id: 'other', effect: { name: 'rest' } };
    await tide.load([daily, other], { at: utc('2026-03-01T00:00:00Z') });
    await tide.advance({ now: utc('2026-03-02T04:00:00Z') });
    await tide.load([other], { at: utc('2026-03-02T05:00:00Z') });
    const before = calls.length;
    gate = new Promise((resolve) => (release = resolve));
    const advancing = tide.advance({ now: utc('2026-03-09T12:00:00Z') });
    await vi.waitFor(() => expect(stalled).toBe(true));
    const loading = tide.load([daily, other], { at: utc('2026-03-09T12:00:00Z') });
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await Promise.all([advancing, loading]);
    await tide.advance({ now: utc('2026-03-10T03:00:00Z') });
    expect(calls.length - before).toBe(1);
  });

  it('a clock turned off by a load and on again by another, with no advance between, does not replay the pause', async () => {
    const calls: unknown[] = [];
    const tide = createTide({ store: createMemoryStore(), transform: testTransform, effects: { work: { run: (input) => (calls.push(input), { ok: true }) } } });
    await tide.load([daily], { at: utc('2026-03-02T00:00:00Z') });
    await tide.advance({ now: utc('2026-03-02T01:00:00Z') });
    await tide.load([{ ...daily, enabled: false }], { at: utc('2026-03-02T05:00:00Z') });
    await tide.load([daily], { at: utc('2026-03-09T12:00:00Z') });
    await tide.advance({ now: utc('2026-03-09T12:00:00Z') });
    expect(calls).toHaveLength(0);
  });

  it('a clock taken out by a load with no `at` and put back does not replay the days it had none', async () => {
    const calls: unknown[] = [];
    const tide = createTide({ store: createMemoryStore(), transform: testTransform, effects: { work: { run: (input) => (calls.push(input), { ok: true }) } } });
    await tide.load([daily]);
    await tide.advance({ now: utc('2026-03-02T01:00:00Z') });
    await tide.advance({ now: utc('2026-03-02T04:00:00Z') });
    expect(calls).toHaveLength(1);
    await tide.load([{ ...daily, on: { manual: {} } }]);
    await tide.advance({ now: utc('2026-03-05T12:00:00Z') });
    await tide.load([daily]);
    await tide.advance({ now: utc('2026-03-05T13:00:00Z') });
    expect(calls).toHaveLength(1);
    await tide.advance({ now: utc('2026-03-06T03:00:00Z') });
    expect(calls).toHaveLength(2);
  });

  it('a run settled by an advance that stopped before its fact was admitted is due now, so the janitor still finishes it', async () => {
    const store = createMemoryStore();
    const { tide } = await engineOn(store, []);
    const now = utc('2026-03-02T12:00:00Z');
    expect(await tide.nextDue(now)).toBeUndefined();
    await store.appendIfAbsent('run', { reflexId: 'daily', version: 'v', cause: 'manual:1', state: 'settled', depth: 0, total: 1, done: 1, failed: 0, dueAt: now - 60_000, createdAt: now - 60_000, settledAt: now - 30_000 });
    expect(await tide.nextDue(now)).toBe(now);
  });

  it('a store that keeps no `materializedUnder` still has each clock due at its next occurrence, not now', async () => {
    const inner = createMemoryStore();
    const forgetful: TideStore = {
      ...inner,
      query: async <T extends TableName>(spec: QuerySpec<T>) => (await inner.query(spec)).map((row) => (spec.table === 'state' ? { ...row, materializedUnder: undefined } : row)),
    };
    const { tide, calls } = await engineOn(forgetful, [daily]);
    await tide.advance({ now: utc('2026-03-02T01:00:00Z') });
    expect(await tide.nextDue(utc('2026-03-02T01:30:00Z'))).toBe(utc('2026-03-02T02:00:00Z'));
    await tide.advance({ now: utc('2026-03-02T04:00:00Z') });
    expect(calls).toHaveLength(1);
    await tide.load([{ ...daily, enabled: false }]);
    await tide.advance({ now: utc('2026-03-02T04:00:00Z') });
    expect(await tide.nextDue(utc('2026-03-02T04:00:00Z'))).toBe(utc('2026-03-03T02:00:00Z'));
  });

  it('a bookmark another process moved under its own definition of the clock is moved back once, then at the next occurrence, and none is lost', async () => {
    const store = createMemoryStore();
    const here = await engineOn(store, [daily]);
    const there = await engineOn(store, [{ ...daily, on: { clock: { every: 'day', at: '05:00', tz: vienna } } }]);
    await here.tide.advance({ now: utc('2026-03-02T00:00:00Z') });
    await there.tide.advance({ now: utc('2026-03-02T00:10:00Z') });
    expect(await here.tide.nextDue(utc('2026-03-02T00:20:00Z'))).toBe(utc('2026-03-02T00:20:00Z'));
    await here.tide.advance({ now: utc('2026-03-02T00:20:00Z') });
    await there.tide.advance({ now: utc('2026-03-02T00:30:00Z') });
    expect(await here.tide.nextDue(utc('2026-03-02T00:40:00Z'))).toBe(utc('2026-03-02T02:00:00Z'));
    await here.tide.advance({ now: utc('2026-03-02T02:00:00Z') });
    expect(here.calls).toHaveLength(1);
  });

  it('a clock turned off in one process is taken back from a process that still runs it on, so turning it on replays nothing', async () => {
    const store = createMemoryStore();
    const on = await engineOn(store, [daily]);
    await on.tide.advance({ now: utc('2026-03-02T00:00:00Z') });
    const off = createTide({ store, transform: testTransform, effects: { work: { run: () => ({ ok: true }) } } });
    await off.load([{ ...daily, enabled: false }], { at: utc('2026-03-02T00:05:00Z') });
    await off.advance({ now: utc('2026-03-02T00:10:00Z') });
    await on.tide.advance({ now: utc('2026-03-02T00:20:00Z') });
    expect(await off.nextDue(utc('2026-03-02T00:30:00Z'))).toBe(utc('2026-03-02T00:30:00Z'));
    await off.advance({ now: utc('2026-03-02T00:30:00Z') });
    const calls: unknown[] = [];
    const later = createTide({ store, transform: testTransform, effects: { work: { run: (input) => (calls.push(input), { ok: true }) } } });
    await later.load([daily], { at: utc('2026-03-09T12:00:00Z'), resume: true });
    await later.advance({ now: utc('2026-03-09T12:00:00Z') });
    expect(calls).toHaveLength(0);
  });

  it('a bookmark kept from before it said what it was moved under is gone on from once, and then recorded', async () => {
    const store = createMemoryStore();
    await store.appendIfAbsent('state', { reflexId: 'daily', armedAt: 0, materializedThrough: utc('2026-03-02T01:00:00Z') });
    const { tide, calls } = await engineOn(store, [daily]);
    await tide.advance({ now: utc('2026-03-02T04:00:00Z') });
    expect(calls).toHaveLength(1);
    expect((await store.query({ table: 'state', where: { reflexId: 'daily' } }))[0]?.materializedUnder).toBeDefined();
  });
});
