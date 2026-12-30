import { describe, expect, it, vi } from 'vitest';
import {
  cloneValue,
  createTimeoutError,
  raceWithAbort,
  unrefTimer,
  validateNonNegativeDuration,
} from '../../src/utils.js';

describe('utils', () => {
  describe('validateNonNegativeDuration', () => {
    it('accepts undefined, zero, and finite positive numbers', () => {
      expect(() => validateNonNegativeDuration('ttlMs', undefined)).not.toThrow();
      expect(() => validateNonNegativeDuration('ttlMs', 0)).not.toThrow();
      expect(() => validateNonNegativeDuration('ttlMs', 12.5)).not.toThrow();
      expect(() => validateNonNegativeDuration('ttlMs', 60_000)).not.toThrow();
    });

    it('throws RangeError for negative, NaN, and non-finite values', () => {
      for (const bad of [-1, -0.001, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(() => validateNonNegativeDuration('timeoutMs', bad)).toThrow(RangeError);
        expect(() => validateNonNegativeDuration('timeoutMs', bad)).toThrow(
          'timeoutMs must be a finite, non-negative number',
        );
      }
    });
  });

  describe('unrefTimer', () => {
    it('calls unref() when timer exposes unref method', () => {
      const unref = vi.fn();
      const timerLike = { unref } as unknown as ReturnType<typeof setTimeout>;
      unrefTimer(timerLike);
      expect(unref).toHaveBeenCalledTimes(1);
    });

    it('handles undefined, null, and timer-like values without unref safely', () => {
      expect(() => unrefTimer(undefined)).not.toThrow();
      expect(() => unrefTimer(null as unknown as ReturnType<typeof setTimeout>)).not.toThrow();
      expect(() => unrefTimer(42 as unknown as ReturnType<typeof setTimeout>)).not.toThrow();
      expect(() => unrefTimer({} as unknown as ReturnType<typeof setTimeout>)).not.toThrow();
    });
  });

  describe('createTimeoutError', () => {
    it('returns a DOMException with TimeoutError name', () => {
      const error = createTimeoutError();
      expect(error).toBeInstanceOf(DOMException);
      expect(error.name).toBe('TimeoutError');
      expect(error.message).toBe('The operation was aborted due to timeout');
    });
  });

  describe('cloneValue', () => {
    it('returns the exact reference when clone is false or undefined', () => {
      const original = { nested: { list: [1, 2, 3] } };
      expect(cloneValue(original, undefined)).toBe(original);
      expect(cloneValue(original, false)).toBe(original);
    });

    it('deep-clones cloneable structures when clone is true', () => {
      const original = {
        nested: { list: [1, 2] },
        date: new Date('2026-01-01T00:00:00.000Z'),
        tags: new Set(['a', 'b']),
      };
      const cloned = cloneValue(original, true);
      expect(cloned).not.toBe(original);
      expect(cloned.nested).not.toBe(original.nested);
      expect(cloned.date.getTime()).toBe(original.date.getTime());
      expect(cloned.tags).toEqual(original.tags);
    });

    it('falls back to JSON round-trip when structuredClone throws DataCloneError', () => {
      const original = {
        ok: true,
        nested: { count: 2 },
        fn: () => 'not-cloneable',
      };
      const cloned = cloneValue(original, true);
      expect(cloned).not.toBe(original);
      expect(cloned.ok).toBe(true);
      expect(cloned.nested).toEqual({ count: 2 });
    });

    it('falls back to identity when both structuredClone and JSON.stringify fail', () => {
      const circularWithFn: Record<string, unknown> = { fn: () => 1 };
      circularWithFn.self = circularWithFn;

      const cloned = cloneValue(circularWithFn, true);
      expect(cloned).toBe(circularWithFn);
    });

    it('invokes custom cloner functions', () => {
      const original = { items: [1, 2, 3] };
      const cloned = cloneValue(original, (val) => ({ items: [...val.items] }));
      expect(cloned).not.toBe(original);
      expect(cloned.items).not.toBe(original.items);
      expect(cloned.items).toEqual([1, 2, 3]);
    });
  });

  describe('raceWithAbort', () => {
    it('resolves normally and removes the abort listener on settlement', async () => {
      const ac = new AbortController();
      const removeSpy = vi.spyOn(ac.signal, 'removeEventListener');

      const result = await raceWithAbort(Promise.resolve('ok'), ac.signal, (s) => s.reason);
      expect(result).toBe('ok');
      expect(removeSpy).toHaveBeenCalledTimes(1);
    });

    it('rejects normally and removes the abort listener when operation fails', async () => {
      const ac = new AbortController();
      const removeSpy = vi.spyOn(ac.signal, 'removeEventListener');
      const err = new Error('boom');

      await expect(raceWithAbort(Promise.reject(err), ac.signal, (s) => s.reason)).rejects.toBe(
        err,
      );
      expect(removeSpy).toHaveBeenCalledTimes(1);
    });

    it('rejects immediately when signal is already aborted', async () => {
      const ac = new AbortController();
      const reason = new Error('already cancelled');
      ac.abort(reason);

      let settleLater!: (v: string) => void;
      const pending = new Promise<string>((resolve) => {
        settleLater = resolve;
      });

      await expect(raceWithAbort(pending, ac.signal, (s) => s.reason)).rejects.toBe(reason);
      settleLater('ignored');
    });

    it('rejects on mid-flight abort and ignores subsequent late settlement or rejection', async () => {
      const ac = new AbortController();
      const abortReason = new Error('aborted mid-flight');

      let rejectLater!: (e: unknown) => void;
      const slow = new Promise<string>((_resolve, reject) => {
        rejectLater = reject;
      });

      const raced = raceWithAbort(slow, ac.signal, (s) => s.reason);
      ac.abort(abortReason);
      await expect(raced).rejects.toBe(abortReason);

      // Late rejection after abort must not emit an unhandled rejection
      rejectLater(new Error('late error after abort'));
      await Promise.resolve();
    });

    it('suppresses unhandled rejections when operation fails after pre-abort or synchronous abort', async () => {
      const preAborted = new AbortController();
      const preReason = new Error('pre-aborted');
      preAborted.abort(preReason);

      let rejectPre!: (e: unknown) => void;
      const prePending = new Promise<string>((_resolve, reject) => {
        rejectPre = reject;
      });
      await expect(raceWithAbort(prePending, preAborted.signal, (s) => s.reason)).rejects.toBe(
        preReason,
      );
      rejectPre(new Error('rejected after pre-abort'));

      // Also cover non-standard AbortSignal stubs that toggle aborted synchronously inside addEventListener
      const syncReason = new Error('aborted during listener registration');
      const syncStubSignal: {
        aborted: boolean;
        reason: unknown;
        addEventListener(): void;
        removeEventListener(): void;
      } = {
        aborted: false,
        reason: syncReason,
        addEventListener() {
          syncStubSignal.aborted = true;
        },
        removeEventListener() {},
      };

      await expect(
        raceWithAbort(
          Promise.reject(new Error('rejected after sync abort')),
          syncStubSignal as unknown as AbortSignal,
          (s) => s.reason,
        ),
      ).rejects.toBe(syncReason);

      // Flush a macrotask turn so Node's unhandledRejection check fires before test completion.
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    it('ignores late abort listener firing after settlement on non-standard signals', async () => {
      let capturedAbort: (() => void) | undefined;
      const customSignal = {
        aborted: false,
        reason: new Error('late'),
        addEventListener(_ev: string, fn: () => void) {
          capturedAbort = fn;
        },
        removeEventListener() {},
      } as unknown as AbortSignal;

      await expect(
        raceWithAbort(Promise.resolve('ok'), customSignal, (s) => s.reason),
      ).resolves.toBe('ok');
      expect(() => capturedAbort?.()).not.toThrow();
    });
  });
});
