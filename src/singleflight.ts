import { serializeKey } from './serializer.js';
import {
  cloneValue,
  createTimeoutError,
  raceWithAbort,
  unrefTimer,
  validateNonNegativeDuration,
} from './utils.js';

/**
 * Configuration options for a `SingleFlight` execution.
 */
export interface FlightOptions<T> {
  /** Maximum duration in milliseconds before aborting the flight via `AbortSignal` and rejecting waiters. */
  timeoutMs?: number | undefined;
  /** Clone resolved values per caller (`true` uses `structuredClone` with JSON/identity fallback; or supply a custom cloner). */
  clone?: boolean | ((val: T) => T) | undefined;
  /** Maximum coalesce window in milliseconds before evicting the key so new callers start a fresh flight. */
  maxFlightWindowMs?: number | undefined;
  /**
   * Optional per-caller `AbortSignal`. When this signal aborts, only this caller's
   * returned Promise rejects — the shared upstream flight continues for remaining callers.
   */
  signal?: AbortSignal | undefined;
}

/**
 * Result returned by `SingleFlight.doWithMeta()`.
 */
export interface FlightResult<T> {
  /** Resolved payload (cloned per caller when `clone` is enabled). */
  value: T;
  /** `true` when multiple callers shared this flight execution. */
  shared: boolean;
  /** Total number of callers coalesced onto this flight. */
  coalescedCount: number;
}

/**
 * Snapshot of lifetime counters returned by `SingleFlight.getStats()`.
 */
export interface SingleFlightStats {
  /** Total `.do()` / `.doWithMeta()` / `.wrap()` invocations entering coordination. */
  totalCalls: number;
  /** Upstream `fn` executions started. */
  executedFlights: number;
  /** Calls that joined an already-active flight. */
  coalescedCalls: number;
  /** Failed or timed-out upstream flights (counted once per failed flight). */
  errors: number;
}

interface FlightEntry<T> {
  controller: AbortController;
  signal: AbortSignal;
  promise: Promise<T>;
  callers: number;
  timer?: ReturnType<typeof setTimeout> | undefined;
  timeoutTimer?: ReturnType<typeof setTimeout> | undefined;
  abortListener?: (() => void) | undefined;
}

const DEFAULT_SINGLETON_KEY = Symbol.for('flight-shield.default');

function getAbortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('The flight was aborted');
}

function getCallerAbortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

/**
 * Deduplicates concurrent async operations keyed by string so N identical
 * callers share a single upstream execution.
 */
export class SingleFlight {
  private readonly inflight = new Map<string, FlightEntry<unknown>>();
  private totalCalls = 0;
  private executedFlights = 0;
  private coalescedCalls = 0;
  private flightErrors = 0;

  /** Number of active keys currently in flight. */
  get inFlightCount(): number {
    return this.inflight.size;
  }

  /** Returns a plain snapshot of lifetime flight counters. */
  getStats(): SingleFlightStats {
    return {
      totalCalls: this.totalCalls,
      executedFlights: this.executedFlights,
      coalescedCalls: this.coalescedCalls,
      errors: this.flightErrors,
    };
  }

  /** Resets lifetime flight counters without disturbing active in-flight work. */
  resetStats(): void {
    this.totalCalls = 0;
    this.executedFlights = 0;
    this.coalescedCalls = 0;
    this.flightErrors = 0;
  }

  /** Executes `fn` once per active `key` and returns value plus coalescing metadata. */
  doWithMeta<T>(
    key: string,
    fn: (signal: AbortSignal) => Promise<T>,
    options?: FlightOptions<T>,
  ): Promise<FlightResult<T>> {
    validateNonNegativeDuration('timeoutMs', options?.timeoutMs);
    validateNonNegativeDuration('maxFlightWindowMs', options?.maxFlightWindowMs);

    const callerSignal = options?.signal;
    if (callerSignal?.aborted) {
      return Promise.reject(getCallerAbortReason(callerSignal));
    }

    this.totalCalls += 1;

    const current = this.inflight.get(key) as FlightEntry<T> | undefined;
    if (current !== undefined) {
      this.coalescedCalls += 1;
      current.callers += 1;
      return this.resultFor(current, options, callerSignal, options?.timeoutMs);
    }

    this.executedFlights += 1;
    const entry = this.createEntry(fn, options);
    this.inflight.set(key, entry as FlightEntry<unknown>);
    this.installWindowTimer(key, entry, options?.maxFlightWindowMs);

    entry.abortListener = () => {
      this.removeEntry(key, entry);
    };
    entry.signal.addEventListener('abort', entry.abortListener, { once: true });
    if (entry.signal.aborted) {
      entry.abortListener();
    }

    // Cleanup on settlement clears both inflight entry and timeout timer.
    const onResolved = (): void => {
      this.clearTimeoutTimer(entry);
      this.removeEntry(key, entry);
    };
    const onRejected = (): void => {
      this.flightErrors += 1;
      this.clearTimeoutTimer(entry);
      this.removeEntry(key, entry);
    };
    void entry.promise.then(onResolved, onRejected);

    return this.resultFor(entry, options, callerSignal);
  }

  /** Executes `fn` once per active `key` and shares the resolved value or error across concurrent callers. */
  do<T>(
    key: string,
    fn: (signal: AbortSignal) => Promise<T>,
    options?: FlightOptions<T>,
  ): Promise<T> {
    return this.doWithMeta(key, fn, options).then(({ value }) => value);
  }

  /**
   * Wraps an async function or method so concurrent calls with matching arguments
   * share a single execution, preserving the receiver `this` context.
   *
   * @param fn - Async function or method to deduplicate across concurrent calls.
   * @param options - Optional flight settings (`timeoutMs`, `clone`,
   *   `maxFlightWindowMs`, `signal`) plus an optional `keyFn` override.
   * @returns A wrapped function with the same signature as `fn`. Rejections from
   *   `keyFn` are returned as rejected promises (never thrown synchronously), and
   *   invalid `timeoutMs`/`maxFlightWindowMs` reject with `RangeError`.
   *
   * @example
   * ```ts
   * const fetchUser = singleFlight.wrap(
   *   async (id: string) => db.users.findById(id),
   *   { keyFn: (id) => `user:${id}`, timeoutMs: 5_000 },
   * );
   * ```
   */
  wrap<Args extends unknown[], T>(
    fn: (...args: Args) => Promise<T>,
    options?: FlightOptions<T> & { keyFn?: ((...args: Args) => string) | undefined },
  ): (...args: Args) => Promise<T> {
    const { keyFn, ...flightOptions } = options ?? {};
    const self = this;

    // Regular function preserves call-site `this` for class/object methods.
    return function (this: unknown, ...args: Args): Promise<T> {
      let key: string;
      try {
        key = keyFn === undefined
          ? serializeKey({ __len: args.length, __args: args })
          : keyFn(...args);
      } catch (error) {
        return Promise.reject(error);
      }
      const receiver = this;
      return self.do(key, () => fn.apply(receiver, args), flightOptions);
    };
  }

  /**
   * Evicts `key` from the in-flight map so subsequent callers start a fresh flight,
   * without aborting existing waiters (Go `singleflight.Group.Forget` semantics).
   *
   * @param key - Active flight key to detach.
   * @returns `true` if an in-flight entry was evicted; `false` if no active
   *   flight existed for `key`.
   */
  forget(key: string): boolean {
    const entry = this.inflight.get(key);
    if (entry === undefined) {
      return false;
    }

    this.removeEntry(key, entry);
    return true;
  }

  /**
   * Evicts `key` and aborts its shared `AbortSignal`, rejecting all waiting callers
   * with `new Error(\`Flight aborted: ${key}\`)`.
   *
   * @param key - Active flight key to cancel and evict.
   * @returns `true` if an in-flight entry was aborted and removed; `false` if
   *   no active flight existed for `key`.
   */
  abort(key: string): boolean {
    const entry = this.inflight.get(key);
    if (entry === undefined) {
      return false;
    }

    this.clearTimeoutTimer(entry);
    this.removeEntry(key, entry);
    entry.controller.abort(new Error(`Flight aborted: ${key}`));
    return true;
  }

  private createEntry<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    options?: FlightOptions<T>,
  ): FlightEntry<T> {
    const controller = new AbortController();
    const signal = controller.signal;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    if (options?.timeoutMs !== undefined) {
      timeoutTimer = setTimeout(() => {
        controller.abort(createTimeoutError());
      }, options.timeoutMs);
      unrefTimer(timeoutTimer);
    }

    const operation = Promise.resolve().then(() => {
      if (signal.aborted) {
        return Promise.reject(getAbortReason(signal));
      }
      return fn(signal);
    });
    const promise = raceWithAbort(operation, signal, getAbortReason);

    return {
      controller,
      signal,
      promise,
      callers: 1,
      timeoutTimer,
    };
  }

  private resultFor<T>(
    entry: FlightEntry<T>,
    options?: FlightOptions<T>,
    callerSignal?: AbortSignal,
    waiterTimeoutMs?: number,
  ): Promise<FlightResult<T>> {
    const resultPromise = entry.promise.then((value) => {
      const coalescedCount = entry.callers;
      return {
        value: cloneValue(value, options?.clone),
        shared: coalescedCount > 1,
        coalescedCount,
      };
    });

    const signalRaced = callerSignal === undefined
      ? resultPromise
      : raceWithAbort(resultPromise, callerSignal, getCallerAbortReason);

    if (waiterTimeoutMs === undefined) {
      return signalRaced;
    }

    return new Promise<FlightResult<T>>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        reject(createTimeoutError());
      }, waiterTimeoutMs);
      unrefTimer(timer);

      signalRaced.then(
        (value) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  private installWindowTimer<T>(
    key: string,
    entry: FlightEntry<T>,
    maxFlightWindowMs: number | undefined,
  ): void {
    if (maxFlightWindowMs === undefined) {
      return;
    }

    const timer = setTimeout(() => {
      this.removeEntry(key, entry);
    }, maxFlightWindowMs);
    entry.timer = timer;
    unrefTimer(timer);
  }

  private clearTimeoutTimer<T>(entry: FlightEntry<T>): void {
    if (entry.timeoutTimer !== undefined) {
      clearTimeout(entry.timeoutTimer);
      entry.timeoutTimer = undefined;
    }
  }

  private removeEntry<T>(key: string, entry: FlightEntry<T>): void {
    // Reference-checked ABA guard: only delete if `key` still points to this entry.
    if (this.inflight.get(key) === entry) {
      this.inflight.delete(key);
    }

    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }

    if (entry.abortListener !== undefined) {
      entry.signal.removeEventListener('abort', entry.abortListener);
      entry.abortListener = undefined;
    }
  }
}

type GlobalWithSingleton = typeof globalThis & { [key: symbol]: unknown };

function getDefaultSingleFlight(): SingleFlight {
  const globalScope = globalThis as GlobalWithSingleton;
  const existing = globalScope[DEFAULT_SINGLETON_KEY];

  if (existing !== undefined && typeof (existing as SingleFlight).do === 'function') {
    return existing as SingleFlight;
  }

  const instance = new SingleFlight();
  globalScope[DEFAULT_SINGLETON_KEY] = instance;
  return instance;
}

/** Process-wide default `SingleFlight` singleton stored on `globalThis`. */
export const defaultSingleFlight = getDefaultSingleFlight();
/** Alias for `defaultSingleFlight`. */
export const singleFlight = defaultSingleFlight;
