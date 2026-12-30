import { describe, expect, it, vi } from 'vitest';
import { defaultSingleFlight, singleFlight, SingleFlight } from '../../src/singleflight.js';

describe('SingleFlight', () => {
  it('exposes process-wide default singleton aliases and reuses globalThis across module reloads', async () => {
    expect(singleFlight).toBe(defaultSingleFlight);
    expect(defaultSingleFlight).toBeInstanceOf(SingleFlight);
    const key = Symbol.for('flight-shield.default');
    expect((globalThis as Record<symbol, unknown>)[key]).toBe(defaultSingleFlight);

    vi.resetModules();
    const reloaded = await import('../../src/singleflight.js');
    expect(reloaded.defaultSingleFlight).toBe(defaultSingleFlight);
    expect(reloaded.singleFlight).toBe(singleFlight);
  });

  it('validates timeoutMs and maxFlightWindowMs bounds', () => {
    const sf = new SingleFlight();
    expect(() => sf.do('bad-timeout', async () => 'x', { timeoutMs: -1 })).toThrow(RangeError);
    expect(() => sf.do('bad-timeout', async () => 'x', { timeoutMs: Number.NaN })).toThrow(RangeError);
    expect(() => sf.do('bad-window', async () => 'x', { maxFlightWindowMs: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  });

  it('reports shared: false and coalescedCount: 1 for solo calls', async () => {
    const sf = new SingleFlight();
    const res = await sf.doWithMeta('solo', async () => 'single');
    expect(res).toEqual({
      value: 'single',
      shared: false,
      coalescedCount: 1,
    });
    expect(sf.inFlightCount).toBe(0);
  });

  it('coalesces concurrent calls and reports shared metadata', async () => {
    const sf = new SingleFlight();
    let executions = 0;

    const calls = Array.from({ length: 100 }, () =>
      sf.doWithMeta('user:1', async () => {
        executions += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { userId: 'user:1' };
      }),
    );

    const results = await Promise.all(calls);

    expect(executions).toBe(1);
    expect(results.every((result) => result.shared)).toBe(true);
    expect(results.every((result) => result.coalescedCount === 100)).toBe(true);
    expect(results.every((result) => result.value.userId === 'user:1')).toBe(true);
    expect(sf.inFlightCount).toBe(0);
  });

  it('propagates synchronous and async errors, evicts the key, and permits fresh calls', async () => {
    const sf = new SingleFlight();
    const failure = new Error('upstream failed');
    let shouldFail = true;

    const fn = async (): Promise<string> => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (shouldFail) {
        throw failure;
      }
      return 'recovered';
    };

    const waitingCalls = await Promise.allSettled([
      sf.do('failure', fn),
      sf.do('failure', fn),
      sf.do('failure', fn),
    ]);

    expect(waitingCalls.every((result) => result.status === 'rejected' && result.reason === failure)).toBe(true);
    expect(sf.inFlightCount).toBe(0);

    shouldFail = false;
    await expect(sf.do('failure', fn)).resolves.toBe('recovered');

    // Also verifies synchronous throws inside fn reject cleanly and evict the key
    await expect(
      sf.do('sync-throw', () => {
        throw new Error('sync boom');
      }),
    ).rejects.toThrow('sync boom');
    expect(sf.inFlightCount).toBe(0);
  });

  it('aborts timed out work and frees the key', async () => {
    const sf = new SingleFlight();
    let aborted = false;

    const pending = sf.do(
      'hung',
      async (signal) => {
        signal.addEventListener('abort', () => {
          aborted = true;
        });
        return new Promise<string>(() => {});
      },
      { timeoutMs: 25 },
    );

    await expect(pending).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(aborted).toBe(true);
    expect(sf.inFlightCount).toBe(0);
  });

  it('isolates references when clone is true or custom function, and handles non-cloneable values', async () => {
    const sf = new SingleFlight();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const fn = async () => {
      await gate;
      return { nested: { value: 1 } };
    };

    const first = sf.do('clone', fn, { clone: true });
    const second = sf.do('clone', fn, { clone: true });
    release();

    const [firstValue, secondValue] = await Promise.all([first, second]);
    firstValue.nested.value = 99;
    expect(secondValue.nested.value).toBe(1);

    const nonCloneable = await sf.do(
      'fn-value',
      async () => ({
        name: 'test',
        helper: () => 42,
        sym: Symbol('private'),
      }),
      { clone: true },
    );
    expect(nonCloneable.name).toBe('test');

    const custom = await sf.do(
      'custom-clone',
      async () => ({ items: [1, 2] }),
      { clone: (v) => ({ items: [...v.items, 3] }) },
    );
    expect(custom.items).toEqual([1, 2, 3]);
  });

  it('forget() returns false for absent keys, evicts without aborting, and avoids ABA races', async () => {
    const sf = new SingleFlight();
    expect(sf.forget('nonexistent')).toBe(false);

    let releaseA!: (value: string) => void;
    let releaseB!: (value: string) => void;
    const gateA = new Promise<string>((resolve) => { releaseA = resolve; });
    const gateB = new Promise<string>((resolve) => { releaseB = resolve; });

    const flightA1 = sf.do('shared-key', async () => gateA);
    const flightA2 = sf.do('shared-key', async () => gateA);
    expect(sf.inFlightCount).toBe(1);

    expect(sf.forget('shared-key')).toBe(true);
    expect(sf.inFlightCount).toBe(0);

    const flightB = sf.do('shared-key', async () => gateB);
    expect(sf.inFlightCount).toBe(1);

    releaseA('result-a');
    await expect(Promise.all([flightA1, flightA2])).resolves.toEqual(['result-a', 'result-a']);
    // Flight A settlement must not delete Flight B from inflight map
    expect(sf.inFlightCount).toBe(1);

    releaseB('result-b');
    await expect(flightB).resolves.toBe('result-b');
    expect(sf.inFlightCount).toBe(0);
  });

  it('abort() returns false for absent keys, hard-cancels waiters, and skips unstarted fn synchronously', async () => {
    const sf = new SingleFlight();
    expect(sf.abort('missing')).toBe(false);

    const caller1 = sf.do('abort-me', async () => new Promise<string>(() => {}));
    const caller2 = sf.do('abort-me', async () => new Promise<string>(() => {}));
    expect(sf.abort('abort-me')).toBe(true);
    const settled = await Promise.allSettled([caller1, caller2]);
    expect(settled.every((r) => r.status === 'rejected')).toBe(true);
    expect(sf.inFlightCount).toBe(0);

    let invoked = false;
    const earlyPending = sf.do('early-abort', async () => {
      invoked = true;
      return 'never';
    });
    expect(sf.abort('early-abort')).toBe(true);
    await expect(earlyPending).rejects.toThrow('Flight aborted: early-abort');
    await Promise.resolve();
    expect(invoked).toBe(false);
  });

  it('wrap() preserves this context, distinguishes args length, and converts sync keyFn throws', async () => {
    const sf = new SingleFlight();

    class UserService {
      dbName = 'production';
      async getUser(id: string): Promise<string> {
        return `${this.dbName}:user:${id}`;
      }
    }

    const service = new UserService();
    const wrappedMethod = sf.wrap(service.getUser, {
      keyFn: (id) => `user:${id}`,
    });
    await expect(wrappedMethod.call(service, '42')).resolves.toBe('production:user:42');

    let callCount = 0;
    const fn = sf.wrap(async (...args: unknown[]) => {
      callCount += 1;
      return args.length;
    });

    const [zeroArgs, oneArg] = await Promise.all([fn(), fn(undefined)]);
    expect(zeroArgs).toBe(0);
    expect(oneArg).toBe(1);
    expect(callCount).toBe(2);

    const throwingFn = sf.wrap(async (id: string) => id, {
      keyFn: () => {
        throw new Error('invalid key');
      },
    });
    await expect(throwingFn('42')).rejects.toThrow('invalid key');
    expect(sf.inFlightCount).toBe(0);
  });

  it('keeps timeoutMs active after maxFlightWindowMs evicts the key', async () => {
    const sf = new SingleFlight();
    let aborted = false;

    const first = sf.do(
      'window-timeout',
      (signal) =>
        new Promise<string>(() => {
          signal.addEventListener('abort', () => {
            aborted = true;
          });
        }),
      { maxFlightWindowMs: 15, timeoutMs: 50 },
    );

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(sf.inFlightCount).toBe(0);

    await expect(sf.do('window-timeout', async () => 'fresh-flight')).resolves.toBe('fresh-flight');
    await expect(first).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(aborted).toBe(true);
  });

  it('supports per-caller AbortSignal (pre-aborted and mid-flight) without cancelling shared flight or emitting MaxListeners warnings', async () => {
    const sf = new SingleFlight();

    const preAborted = new AbortController();
    preAborted.abort(new Error('client disconnected'));
    let invoked = false;
    await expect(
      sf.do('pre-aborted', async () => {
        invoked = true;
        return 'ok';
      }, { signal: preAborted.signal }),
    ).rejects.toThrow('client disconnected');
    expect(invoked).toBe(false);

    const preAbortedDefaultReason = new AbortController();
    preAbortedDefaultReason.abort();
    await expect(
      sf.do('pre-aborted-default', async () => 'ok', { signal: preAbortedDefaultReason.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    const warningSpy = vi.spyOn(process, 'emitWarning');
    let release!: (v: string) => void;
    const gate = new Promise<string>((resolve) => {
      release = resolve;
    });
    let flightAborted = false;

    const ac1 = new AbortController();
    const caller1 = sf.do(
      'shared-caller-signal',
      (signal) => {
        signal.addEventListener('abort', () => {
          flightAborted = true;
        });
        return gate;
      },
      { signal: ac1.signal },
    );
    const otherCallers = Array.from({ length: 15 }, () => {
      const ac = new AbortController();
      return sf.do('shared-caller-signal', () => gate, { signal: ac.signal });
    });

    ac1.abort(new Error('caller-1-cancelled'));
    await expect(caller1).rejects.toThrow('caller-1-cancelled');
    expect(flightAborted).toBe(false);

    release('shared-success');
    const results = await Promise.all(otherCallers);
    expect(results.every((v) => v === 'shared-success')).toBe(true);
    expect(warningSpy).not.toHaveBeenCalled();
  });

  it('tracks getStats() across solo, coalesced, failed, timed-out, aborted, and caller-cancelled calls and supports resetStats()', async () => {
    const sf = new SingleFlight();
    expect(sf.getStats()).toEqual({
      totalCalls: 0,
      executedFlights: 0,
      coalescedCalls: 0,
      errors: 0,
    });

    // Mutating returned snapshot must not affect internal counters.
    const snap = sf.getStats();
    snap.totalCalls = 999;
    expect(sf.getStats().totalCalls).toBe(0);

    // Pre-aborted caller does not enter flight coordination.
    const preAborted = new AbortController();
    preAborted.abort(new Error('gone'));
    await expect(sf.do('pre', async () => 'x', { signal: preAborted.signal })).rejects.toThrow('gone');
    expect(sf.getStats().totalCalls).toBe(0);

    // Coalesced success (3 callers -> 1 execution, 2 coalesced)
    const ok = await Promise.all([
      sf.do('ok', async () => {
        await new Promise((r) => setTimeout(r, 10));
        return 'v';
      }),
      sf.do('ok', async () => 'v'),
      sf.do('ok', async () => 'v'),
    ]);
    expect(ok).toEqual(['v', 'v', 'v']);

    // Caller-only abort while upstream succeeds must NOT count as upstream error
    const callerAc = new AbortController();
    let releaseCallerTest!: (v: string) => void;
    const gate = new Promise<string>((r) => {
      releaseCallerTest = r;
    });
    const cancelled = sf.do('ok2', () => gate, { signal: callerAc.signal });
    const survivor = sf.do('ok2', () => gate);
    callerAc.abort(new Error('caller left'));
    await expect(cancelled).rejects.toThrow('caller left');
    releaseCallerTest('survived');
    await expect(survivor).resolves.toBe('survived');

    // Failed flight counts ONCE even when multiple callers joined
    await Promise.allSettled([
      sf.do('fail', async () => {
        await new Promise((r) => setTimeout(r, 5));
        throw new Error('boom');
      }),
      sf.do('fail', async () => 'unused'),
    ]);

    // Timeout counts as flight error
    await expect(
      sf.do('slow', () => new Promise<string>(() => {}), { timeoutMs: 15 }),
    ).rejects.toMatchObject({ name: 'TimeoutError' });

    // Explicit abort counts as flight error
    const aborted = sf.do('ab', () => new Promise<string>(() => {}));
    await new Promise((r) => setTimeout(r, 5));
    expect(sf.abort('ab')).toBe(true);
    await expect(aborted).rejects.toThrow('Flight aborted: ab');

    expect(sf.getStats()).toEqual({
      totalCalls: 9,
      executedFlights: 5,
      coalescedCalls: 4,
      errors: 3,
    });

    // Resetting clears counters without breaking an active flight
    let releaseActive!: (v: string) => void;
    const activeGate = new Promise<string>((r) => { releaseActive = r; });
    const activePromise = sf.do('active', () => activeGate);
    sf.resetStats();
    expect(sf.getStats()).toEqual({
      totalCalls: 0,
      executedFlights: 0,
      coalescedCalls: 0,
      errors: 0,
    });
    expect(sf.inFlightCount).toBe(1);
    releaseActive('done');
    await expect(activePromise).resolves.toBe('done');
    expect(sf.inFlightCount).toBe(0);
  });

  it('enforces options.timeoutMs for coalesced waiters without aborting the shared flight', async () => {
    const sf = new SingleFlight();
    let release!: (value: string) => void;
    let flightAborted = false;
    const gate = new Promise<string>((resolve) => {
      release = resolve;
    });

    const leader = sf.do('report', (signal) => {
      signal.addEventListener('abort', () => {
        flightAborted = true;
      });
      return gate;
    });

    const fastWaiter = sf.do('report', async () => 'unused', { timeoutMs: 20 });
    const slowMetaWaiter = sf.doWithMeta('report', async () => 'unused', { timeoutMs: 500 });

    await expect(fastWaiter).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(flightAborted).toBe(false);
    expect(sf.inFlightCount).toBe(1);

    release('ok');
    await expect(leader).resolves.toBe('ok');
    await expect(slowMetaWaiter).resolves.toEqual({
      value: 'ok',
      shared: true,
      coalescedCount: 3,
    });
    expect(sf.inFlightCount).toBe(0);
    expect(sf.getStats()).toEqual({
      totalCalls: 3,
      executedFlights: 1,
      coalescedCalls: 2,
      errors: 0,
    });
  });

  it('clears waiter timeout timer when the shared flight settles or caller signal aborts early', async () => {
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    try {
      const sf = new SingleFlight();
      let release1!: (value: string) => void;
      const gate1 = new Promise<string>((resolve) => {
        release1 = resolve;
      });
      const leader1 = sf.do('settle-early', () => gate1);
      const waiter1 = sf.do('settle-early', async () => 'unused', { timeoutMs: 60_000 });
      const callsBeforeSettle = clearSpy.mock.calls.length;
      release1('done');
      await expect(Promise.all([leader1, waiter1])).resolves.toEqual(['done', 'done']);
      expect(clearSpy.mock.calls.length).toBeGreaterThan(callsBeforeSettle);

      let release2!: (value: string) => void;
      const gate2 = new Promise<string>((resolve) => {
        release2 = resolve;
      });
      const leader2 = sf.do('abort-early', () => gate2);
      const ac = new AbortController();
      const waiter2 = sf.do('abort-early', async () => 'unused', {
        signal: ac.signal,
        timeoutMs: 60_000,
      });
      const callsBeforeAbort = clearSpy.mock.calls.length;
      ac.abort(new Error('caller-stopped'));
      await expect(waiter2).rejects.toThrow('caller-stopped');
      expect(clearSpy.mock.calls.length).toBeGreaterThan(callsBeforeAbort);
      release2('still-ok');
      await expect(leader2).resolves.toBe('still-ok');
    } finally {
      clearSpy.mockRestore();
    }
  });

  it('handles AbortSignal stubs with undefined reason, sync abort, waiter rejection after timeout, and late waiter timers', async () => {
    const sf = new SingleFlight();
    const callerSignal = {
      aborted: true,
      reason: undefined,
      addEventListener() {},
      removeEventListener() {},
    } as unknown as AbortSignal;
    await expect(sf.do('caller-no-reason', async () => 'x', { signal: callerSignal })).rejects.toMatchObject({
      name: 'AbortError',
    });

    const listeners: Array<() => void> = [];
    const fakeController = {
      signal: {
        aborted: false,
        reason: undefined as unknown,
        addEventListener(_ev: string, fn: () => void) {
          listeners.push(fn);
          // Simulate signal aborting synchronously during listener registration
          fakeController.signal.aborted = true;
        },
        removeEventListener() {},
      },
      abort() {
        fakeController.signal.aborted = true;
        for (const fn of [...listeners]) fn();
      },
    };
    vi.spyOn(globalThis, 'AbortController').mockImplementationOnce(
      function () {
        return fakeController as unknown as AbortController;
      },
    );

    await expect(sf.do('entry-sync-abort', async () => 'never')).rejects.toThrow('The flight was aborted');
    expect(sf.inFlightCount).toBe(0);

    // Timed-out coalesced waiter ignores subsequent rejection of the shared flight
    let rejectShared!: (reason: unknown) => void;
    const rejectingGate = new Promise<string>((_resolve, reject) => {
      rejectShared = reject;
    });
    const failingLeader = sf.do('late-reject', () => rejectingGate);
    const timedOutWaiter = sf.do('late-reject', async () => 'unused', { timeoutMs: 5 });
    await expect(timedOutWaiter).rejects.toMatchObject({ name: 'TimeoutError' });
    rejectShared(new Error('upstream failed later'));
    await expect(failingLeader).rejects.toThrow('upstream failed later');

    // Late waiter timer callback after settlement is a safe no-op
    let finishEarly!: (value: string) => void;
    const earlyGate = new Promise<string>((resolve) => {
      finishEarly = resolve;
    });
    const earlyLeader = sf.do('late-timer', () => earlyGate);
    vi.spyOn(globalThis, 'clearTimeout').mockImplementationOnce(() => {});
    const fastWaiter = sf.do('late-timer', async () => 'unused', { timeoutMs: 10 });
    finishEarly('fast');
    await expect(Promise.all([earlyLeader, fastWaiter])).resolves.toEqual(['fast', 'fast']);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
});
