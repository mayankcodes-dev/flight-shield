import type { CacheHitStatus, ShieldOptions, ShieldResult, StampedeShield } from './shield.js';

/** Uppercase value emitted in the `X-Cache` response header. */
export type CacheHeaderValue = 'FRESH' | 'STALE' | 'MISS';

/**
 * JSON-serializable HTTP response snapshot cached inside any `CacheAdapter`
 * (including `MemoryCacheAdapter`, `createRedisAdapter`, and `TieredCacheAdapter`).
 */
export interface CachedResponseSnapshot {
  status: number;
  statusText: string;
  headers: Array<[string, string]>;
  body: string;
  encoding: 'utf8' | 'base64';
}

/** Shared HTTP wrapper options forwarded to `StampedeShield.getOrSetWithMeta()`. */
export interface HttpShieldBaseOptions<T>
  extends Omit<ShieldOptions<T>, 'signal'> {
  /** Response header name reporting cache status. @default 'X-Cache' */
  headerName?: string | undefined;
  /**
   * Emit diagnostic headers (`X-Cache-Revalidated`, `X-Flight-Shared`,
   * `X-Flight-Coalesced`, `X-Cache-Error`) alongside `X-Cache`.
   * @default false
   */
  debugHeaders?: boolean | undefined;
  /** HTTP methods eligible for coalescing and caching. @default ['GET', 'HEAD'] */
  methods?: readonly string[] | undefined;
}

/** Options for Web Standard `Request`/`Response` and Hono wrappers. */
export interface WebShieldOptions
  extends HttpShieldBaseOptions<CachedResponseSnapshot> {
  /** Cache key string or resolver derived from the incoming Web `Request`. Defaults to `defaultHttpKey`. */
  key?: string | ((request: Request) => string) | undefined;
  /**
   * Predicate deciding whether a `Response` may be stored in cache.
   * Defaults to caching `2xx` responses (excluding `206`) without
   * `Cache-Control: no-store`, `private`, or `no-cache`.
   * Pass a custom `shouldCacheResponse` to override this default.
   */
  shouldCacheResponse?: ((response: Response) => boolean) | undefined;
  /**
   * Lowercase header names stripped before storing cached snapshots.
   * @default ['set-cookie', 'set-cookie2']
   */
  stripHeaders?: readonly string[] | undefined;
}

/** Minimal structural type for Express/Connect requests (zero dependency on `express`). */
export interface ExpressRequestLike {
  method?: string | undefined;
  originalUrl?: string | undefined;
  url?: string | undefined;
  headers?: Record<string, string | string[] | undefined> | undefined;
  signal?: AbortSignal | undefined;
}

/** Minimal structural type for Express/Connect responses (zero dependency on `express`). */
export interface ExpressResponseLike {
  writableEnded?: boolean | undefined;
  statusCode?: number | undefined;
  setHeader(name: string, value: string): unknown;
  status?(code: number): ExpressResponseLike;
  json?(body: unknown): unknown;
  end?(chunk?: string): unknown;
  on?(event: 'close' | 'finish', listener: () => void): unknown;
  off?(event: 'close' | 'finish', listener: () => void): unknown;
  removeListener?(event: 'close' | 'finish', listener: () => void): unknown;
}

/** Express/Connect `next` callback signature. */
export type ExpressNextLike = (error?: unknown) => void;

/** Options for `withExpressShield`. */
export interface ExpressShieldOptions<Req extends ExpressRequestLike, T>
  extends HttpShieldBaseOptions<T> {
  /** Cache key string or resolver. Defaults to method + canonical path/query. */
  key?: string | ((req: Req) => string) | undefined;
  /** Status code sent on resolved JSON responses. @default 200 */
  statusCode?: number | undefined;
}

/** Minimal structural type for Fastify requests (zero dependency on `fastify`). */
export interface FastifyRequestLike {
  method?: string | undefined;
  url?: string | undefined;
  raw?:
    | {
        url?: string | undefined;
        headers?: Record<string, string | string[] | undefined> | undefined;
        on?(event: 'close', listener: () => void): unknown;
        off?(event: 'close', listener: () => void): unknown;
        removeListener?(event: 'close', listener: () => void): unknown;
      }
    | undefined;
  headers?: Record<string, string | string[] | undefined> | undefined;
  signal?: AbortSignal | undefined;
}

/** Minimal structural type for Fastify replies (zero dependency on `fastify`). */
export interface FastifyReplyLike {
  header(name: string, value: string): unknown;
  raw?:
    | {
        writableEnded?: boolean | undefined;
        on?(event: 'close' | 'finish', listener: () => void): unknown;
        off?(event: 'close' | 'finish', listener: () => void): unknown;
        removeListener?(event: 'close' | 'finish', listener: () => void): unknown;
      }
    | undefined;
}

/** Options for `withFastifyShield`. */
export interface FastifyShieldOptions<Req extends FastifyRequestLike, T>
  extends HttpShieldBaseOptions<T> {
  /** Cache key string or resolver. Defaults to method + canonical path/query. */
  key?: string | ((req: Req) => string) | undefined;
}

/** Minimal structural type for Hono `Context` (zero dependency on `hono`). */
export interface HonoContextLike {
  req: { raw: Request };
  res: Response;
  executionCtx?: { waitUntil?(promise: Promise<unknown>): void } | undefined;
}

/** Hono-compatible middleware signature. */
export type HonoMiddlewareLike<C extends HonoContextLike = HonoContextLike> = (
  c: C,
  next: () => Promise<void>,
) => Promise<void>;

const DEFAULT_METHODS = ['GET', 'HEAD'] as const;
const DEFAULT_HEADER_NAME = 'X-Cache';
const DEFAULT_STRIP_HEADERS = ['set-cookie', 'set-cookie2'] as const;
const ALWAYS_STRIP_ON_SNAPSHOT = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const BASE64_CHUNK_SIZE = 8_192;

const uncacheableSnapshots = new WeakSet<CachedResponseSnapshot>();

function statusToHeader(status: CacheHitStatus): CacheHeaderValue {
  if (status === 'fresh') return 'FRESH';
  if (status === 'stale') return 'STALE';
  return 'MISS';
}

function normalizeMethods(methods?: readonly string[]): Set<string> {
  const source = methods ?? DEFAULT_METHODS;
  return new Set(source.map((m) => m.toUpperCase()));
}

// Code-unit order, not localeCompare: cache keys must not depend on the
// runtime's ICU locale.
function compareQueryPart(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalizeUrl(rawUrl: string): string {
  // Fast path: plain root-relative paths with no query, fragment, escapes, or dot segments.
  if (
    rawUrl.length > 0 &&
    rawUrl.charCodeAt(0) === 47 &&
    rawUrl.charCodeAt(1) !== 47 &&
    rawUrl.indexOf('?') === -1 &&
    rawUrl.indexOf('\\') === -1 &&
    rawUrl.indexOf('#') === -1 &&
    rawUrl.indexOf('%') === -1 &&
    rawUrl.indexOf('/.') === -1
  ) {
    return rawUrl;
  }
  // URL schemes are case-insensitive (RFC 3986 section 3.1).
  const isAbsolute = /^https?:\/\//i.test(rawUrl);
  const trimmed = isAbsolute ? rawUrl : rawUrl.trimStart();
  const slashPrefix = !isAbsolute ? (trimmed.match(/^[/\\]{2,}/)?.[0] ?? '') : '';
  // Prevent WHATWG URL from parsing leading "//" (or "/\", "\\") in relative request
  // targets as a protocol-relative authority host, then restore the exact leading prefix.
  const parseInput = slashPrefix.length > 0 ? `/${trimmed.slice(slashPrefix.length)}` : rawUrl;
  let url: URL;
  try {
    url = new URL(parseInput, 'http://localhost');
  } catch {
    return rawUrl;
  }
  const sorted = Array.from(url.searchParams.entries()).sort((a, b) =>
    a[0] === b[0]
      ? compareQueryPart(a[1], b[1])
      : compareQueryPart(a[0], b[0]),
  );
  const query = new URLSearchParams(sorted).toString();
  const base = isAbsolute
    ? `${url.origin}${url.pathname}`
    : slashPrefix.length > 0
      ? `${slashPrefix}${url.pathname.slice(1)}`
      : url.pathname;
  return query.length > 0 ? `${base}?${query}` : base;
}

/**
 * Generates a deterministic cache key from a Web `Request` using uppercased
 * HTTP method, origin, pathname, and canonically sorted query parameters.
 */
export function defaultHttpKey(request: Request): string {
  return `${request.method.toUpperCase()}:${canonicalizeUrl(request.url)}`;
}

const UNCACHEABLE_CACHE_CONTROL = new Set(['no-store', 'private', 'no-cache']);

function hasCacheControlDirective(header: string, targets: ReadonlySet<string>): boolean {
  const lower = header.toLowerCase();
  let i = 0;
  while (i < lower.length) {
    while (i < lower.length && (lower[i] === ' ' || lower[i] === '\t' || lower[i] === ',')) {
      i += 1;
    }
    const nameStart = i;
    while (
      i < lower.length &&
      lower[i] !== '=' &&
      lower[i] !== ',' &&
      lower[i] !== ' ' &&
      lower[i] !== '\t'
    ) {
      i += 1;
    }
    if (i > nameStart && targets.has(lower.slice(nameStart, i))) {
      return true;
    }
    while (i < lower.length && lower[i] !== ',') {
      if (lower[i] === '"') {
        i += 1;
        while (i < lower.length) {
          if (lower[i] === '\\' && i + 1 < lower.length) {
            i += 2;
          } else if (lower[i] === '"') {
            i += 1;
            break;
          } else {
            i += 1;
          }
        }
      } else {
        i += 1;
      }
    }
  }
  return false;
}

function defaultShouldCacheResponse(response: Response): boolean {
  if (response.status < 200 || response.status >= 300 || response.status === 206) {
    return false;
  }
  const cacheControl = response.headers.get('cache-control');
  if (cacheControl !== null && hasCacheControlDirective(cacheControl, UNCACHEABLE_CACHE_CONTROL)) {
    return false;
  }
  const vary = response.headers.get('vary');
  if (vary !== null) {
    const varyTokens = vary
      .toLowerCase()
      .split(',')
      .map((part) => part.trim());
    if (
      varyTokens.includes('*') ||
      varyTokens.includes('authorization') ||
      varyTokens.includes('cookie')
    ) {
      return false;
    }
  }
  return true;
}

function isTextContentType(contentType: string): boolean {
  const [mediaType, ...parameters] = contentType.split(';');
  /* v8 ignore next -- String.split always yields at least one element */
  const lower = mediaType?.trim().toLowerCase() ?? '';
  // Response.text() always decodes as UTF-8, regardless of the declared charset.
  for (const parameter of parameters) {
    const charset = /^\s*charset\s*=\s*(.*)$/i.exec(parameter);
    if (charset && !/^(?:utf-?8|"utf-?8")$/i.test(charset[1]!.trim())) {
      return false;
    }
  }
  return (
    lower.startsWith('text/') ||
    lower === 'application/json' ||
    lower.endsWith('+json') ||
    lower === 'application/xml' ||
    lower.endsWith('+xml') ||
    lower === 'application/javascript' ||
    lower === 'application/x-www-form-urlencoded'
  );
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(i, i + BASE64_CHUNK_SIZE);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

interface CapturedResponse {
  snapshot: CachedResponseSnapshot;
  /**
   * Set-Cookie headers of an uncacheable response. They stay with the caller
   * whose loader produced them and are never written into the shared snapshot,
   * so coalesced waiters cannot receive another caller's cookies.
   */
  leaderHeaders: Array<[string, string]>;
}

async function captureResponseSnapshot(
  response: Response,
  requestMethod: string,
  options: WebShieldOptions,
): Promise<CapturedResponse> {
  const isHeadRequest = requestMethod.toUpperCase() === 'HEAD';
  const stripSet = new Set(
    (options.stripHeaders ?? DEFAULT_STRIP_HEADERS).map((h) => h.toLowerCase()),
  );
  const shouldCache = options.shouldCacheResponse ?? defaultShouldCacheResponse;
  const cacheable = shouldCache(response);
  const headers: Array<[string, string]> = [];
  const leaderHeaders: Array<[string, string]> = [];
  response.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (!cacheable) {
      // Uncacheable responses go back to the caller as-is: cookies stay per-caller
      // and transport headers keep describing the bytes that are returned.
      if (lower === 'set-cookie' || lower === 'set-cookie2') {
        leaderHeaders.push([name, value]);
        return;
      }
      if (ALWAYS_STRIP_ON_SNAPSHOT.has(lower)) {
        headers.push([name, value]);
        return;
      }
    }
    // Preserve Content-Length on HEAD responses since they carry no body and callers rely on it for metadata.
    const alwaysStrip =
      ALWAYS_STRIP_ON_SNAPSHOT.has(lower) && !(isHeadRequest && lower === 'content-length');
    if (stripSet.has(lower) || alwaysStrip) {
      return;
    }
    headers.push([name, value]);
  });

  const isNullBody = NULL_BODY_STATUSES.has(response.status) || isHeadRequest;

  let body = '';
  let encoding: 'utf8' | 'base64' = 'utf8';
  if (!isNullBody) {
    const contentType = response.headers.get('content-type') ?? '';
    // Uncacheable bodies are returned with their original Content-Length and
    // Content-Encoding, so keep the exact bytes (UTF-8 decoding can drop a BOM or
    // replace invalid bytes).
    if (cacheable && isTextContentType(contentType)) {
      body = await response.text();
      encoding = 'utf8';
    } else {
      const buffer = new Uint8Array(await response.arrayBuffer());
      body = bytesToBase64(buffer);
      encoding = 'base64';
    }
  }

  const snapshot: CachedResponseSnapshot = {
    status: response.status,
    statusText: response.statusText,
    headers,
    body,
    encoding,
  };

  if (!cacheable) {
    uncacheableSnapshots.add(snapshot);
  }

  return { snapshot, leaderHeaders };
}

function collectResponseHeaders<T>(
  result: ShieldResult<T>,
  headerName: string,
  debugHeaders: boolean,
): Array<[string, string]> {
  const pairs: Array<[string, string]> = [[headerName, statusToHeader(result.status)]];
  if (debugHeaders) {
    pairs.push(['X-Cache-Revalidated', String(result.revalidated)]);
    pairs.push(['X-Flight-Shared', String(result.shared)]);
    pairs.push(['X-Flight-Coalesced', String(result.coalescedCount)]);
    pairs.push(['X-Cache-Error', String(result.cacheError)]);
  }
  return pairs;
}

function buildResponseFromSnapshot(
  result: ShieldResult<CachedResponseSnapshot>,
  requestMethod: string,
  headerName: string,
  debugHeaders: boolean,
  leaderHeaders: ReadonlyArray<[string, string]> = [],
): Response {
  const snapshot = result.value;
  const headers = new Headers(snapshot.headers);
  // Per-caller cookies only go to the caller whose own loader ran ('miss'); coalesced waiters get none.
  if (result.status === 'miss') {
    for (const [name, value] of leaderHeaders) {
      headers.append(name, value);
    }
  }
  for (const [name, value] of collectResponseHeaders(result, headerName, debugHeaders)) {
    headers.set(name, value);
  }

  const isNullBody =
    NULL_BODY_STATUSES.has(snapshot.status) || requestMethod.toUpperCase() === 'HEAD';
  const bodyInit: BodyInit | null = isNullBody
    ? null
    : snapshot.encoding === 'base64'
      ? (base64ToBytes(snapshot.body) as BodyInit)
      : snapshot.body;

  return new Response(bodyInit, {
    status: snapshot.status,
    statusText: snapshot.statusText,
    headers,
  });
}

function detectWaitUntil(args: readonly unknown[]): ((promise: Promise<unknown>) => void) | undefined {
  for (const arg of args) {
    if (
      typeof arg === 'object' &&
      arg !== null &&
      typeof (arg as { waitUntil?: unknown }).waitUntil === 'function'
    ) {
      const ctx = arg as { waitUntil(promise: Promise<unknown>): void };
      return ctx.waitUntil.bind(ctx);
    }
  }
  return undefined;
}

function requestWithSignal(request: Request, signal: AbortSignal): Request {
  // Rebuilding a request with a body consumes the original stream, so only
  // bodyless requests (GET/HEAD and bodyless custom methods) are re-bound.
  return request.body === null ? new Request(request, { signal }) : request;
}

function resolveWebShieldOptions(
  request: Request,
  options: WebShieldOptions,
  extraArgs: readonly unknown[],
): ShieldOptions<CachedResponseSnapshot> {
  const userShouldCache = options.shouldCache;
  return {
    ttlMs: options.ttlMs,
    staleTtlMs: options.staleTtlMs,
    beta: options.beta,
    softTimeoutMs: options.softTimeoutMs,
    timeoutMs: options.timeoutMs,
    maxFlightWindowMs: options.maxFlightWindowMs,
    clone: options.clone,
    onBackgroundError: options.onBackgroundError,
    onCacheError: options.onCacheError,
    waitUntil: options.waitUntil ?? detectWaitUntil(extraArgs),
    signal: request.signal,
    shouldCache: (snapshot) => {
      if (uncacheableSnapshots.has(snapshot)) {
        return false;
      }
      return userShouldCache === undefined ? true : userShouldCache(snapshot);
    },
  };
}

function resolveRequestKey<Req>(
  method: string,
  url: string,
  keyOption: string | ((req: Req) => string) | undefined,
  req: Req,
): string {
  if (typeof keyOption === 'string') {
    return keyOption;
  }
  if (typeof keyOption === 'function') {
    return keyOption(req);
  }
  return `${method.toUpperCase()}:${canonicalizeUrl(url)}`;
}

function attachCloseAbort(
  emitter: {
    writableEnded?: boolean | undefined;
    on?(event: 'close' | 'finish', listener: () => void): unknown;
    off?(event: 'close' | 'finish', listener: () => void): unknown;
    removeListener?(event: 'close' | 'finish', listener: () => void): unknown;
  } | undefined,
  externalSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();

  const onExternalAbort = (): void => {
    controller.abort(externalSignal?.reason);
  };

  if (externalSignal !== undefined) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
      return { signal: controller.signal, cleanup: () => {} };
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const onClose = (): void => {
    if (emitter?.writableEnded !== true) {
      controller.abort(new DOMException('Client disconnected', 'AbortError'));
    }
  };
  const onFinish = (): void => {
    detach();
  };
  const detach = (): void => {
    if (emitter?.off !== undefined) {
      emitter.off('close', onClose);
      emitter.off('finish', onFinish);
    } else if (emitter?.removeListener !== undefined) {
      emitter.removeListener('close', onClose);
      emitter.removeListener('finish', onFinish);
    }
    if (externalSignal !== undefined) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  };

  if (emitter?.on !== undefined) {
    emitter.on('close', onClose);
    emitter.on('finish', onFinish);
  }

  return { signal: controller.signal, cleanup: detach };
}

function stripNodeOptions<T>(options: HttpShieldBaseOptions<T>): Omit<ShieldOptions<T>, 'signal'> {
  return {
    ttlMs: options.ttlMs,
    staleTtlMs: options.staleTtlMs,
    beta: options.beta,
    softTimeoutMs: options.softTimeoutMs,
    timeoutMs: options.timeoutMs,
    maxFlightWindowMs: options.maxFlightWindowMs,
    clone: options.clone,
    shouldCache: options.shouldCache,
    waitUntil: options.waitUntil,
    onBackgroundError: options.onBackgroundError,
    onCacheError: options.onCacheError,
  };
}

/**
 * Wraps a Web Standard `(request: Request, ...args) => Promise<Response>` handler
 * (Next.js App Router, Cloudflare Workers, Bun.serve, Deno.serve) with
 * `StampedeShield` coalescing, SWR/XFetch caching, `X-Cache` headers,
 * `request.signal` cancellation, and automatic `ExecutionContext.waitUntil` wiring.
 *
 * @remarks
 * Requests with methods outside `options.methods` (default `GET`/`HEAD`) or
 * containing a `Range` header bypass coalescing and caching.
 *
 * @param shield - `StampedeShield<CachedResponseSnapshot>` instance backing the route.
 * @param handler - Web Standard route handler to wrap.
 * @param options - Optional HTTP caching, keying, header, and SWR settings.
 * @returns A wrapped handler returning responses annotated with `X-Cache`
 *   (`FRESH`, `STALE`, or `MISS`).
 *
 * @example
 * ```ts
 * export const GET = withWebShield(
 *   shield,
 *   async (req) => Response.json({ url: req.url }),
 *   { ttlMs: 30_000, staleTtlMs: 120_000 },
 * );
 * ```
 */
export function withWebShield<Args extends unknown[]>(
  shield: StampedeShield<CachedResponseSnapshot>,
  handler: (request: Request, ...args: Args) => Promise<Response> | Response,
  options: WebShieldOptions = {},
): (request: Request, ...args: Args) => Promise<Response> {
  const allowedMethods = normalizeMethods(options.methods);
  const headerName = options.headerName ?? DEFAULT_HEADER_NAME;
  const debugHeaders = options.debugHeaders ?? false;

  return async (request: Request, ...args: Args): Promise<Response> => {
    const method = request.method.toUpperCase();
    // Bypass coalescing and caching for Range requests so partial slices never collide with full GET entries.
    if (!allowedMethods.has(method) || request.headers.has('range')) {
      return handler(request, ...args);
    }

    const key = typeof options.key === 'string'
      ? options.key
      : typeof options.key === 'function'
        ? options.key(request)
        : defaultHttpKey(request);

    let leaderHeaders: Array<[string, string]> = [];
    const result = await shield.getOrSetWithMeta(
      key,
      async (loaderSignal) => {
        const response = await handler(requestWithSignal(request, loaderSignal), ...args);
        const captured = await captureResponseSnapshot(response, method, options);
        leaderHeaders = captured.leaderHeaders;
        return captured.snapshot;
      },
      resolveWebShieldOptions(request, options, args),
    );

    return buildResponseFromSnapshot(result, method, headerName, debugHeaders, leaderHeaders);
  };
}

/**
 * Returns a Hono-compatible middleware that wraps downstream route handlers
 * with `StampedeShield` caching, `X-Cache` headers, `c.req.raw.signal`, and
 * safe `c.executionCtx.waitUntil` detection (safe across Node, Bun, Deno, and Workers).
 *
 * @remarks
 * Requests with non-allowed methods or a `Range` header pass straight through
 * to `next()`. Accessing `c.executionCtx` is guarded so runtimes without
 * Cloudflare `ExecutionContext` do not throw.
 *
 * @param shield - `StampedeShield<CachedResponseSnapshot>` instance backing the middleware.
 * @param options - Optional HTTP caching, keying, header, and SWR settings.
 * @returns Hono middleware compatible with `app.use(...)` or per-route registration.
 *
 * @example
 * ```ts
 * app.get('/api/items', withHonoShield(shield, { ttlMs: 30_000 }), async (c) => {
 *   return c.json({ items: await loadItems() });
 * });
 * ```
 */
export function withHonoShield<C extends HonoContextLike = HonoContextLike>(
  shield: StampedeShield<CachedResponseSnapshot>,
  options: WebShieldOptions = {},
): HonoMiddlewareLike<C> {
  const allowedMethods = normalizeMethods(options.methods);
  const headerName = options.headerName ?? DEFAULT_HEADER_NAME;
  const debugHeaders = options.debugHeaders ?? false;

  return async (c: C, next: () => Promise<void>): Promise<void> => {
    const request = c.req.raw;
    const method = request.method.toUpperCase();
    // Bypass coalescing and caching for Range requests so partial slices never collide with full GET entries.
    if (!allowedMethods.has(method) || request.headers.has('range')) {
      await next();
      return;
    }

    const key = typeof options.key === 'string'
      ? options.key
      : typeof options.key === 'function'
        ? options.key(request)
        : defaultHttpKey(request);

    let extraArgs: unknown[] = [];
    try {
      const ctx = c.executionCtx;
      if (ctx !== undefined) {
        extraArgs = [ctx];
      }
    } catch {
      // Hono throws when accessing executionCtx outside Cloudflare Workers.
    }

    let returnedResponse: Response | undefined;
    let leaderHeaders: Array<[string, string]> = [];
    const result = await shield.getOrSetWithMeta(
      key,
      async (loaderSignal) => {
        const priorRes = c.res;
        const previousRequest = c.req.raw;
        const sharedRequest = requestWithSignal(previousRequest, loaderSignal);
        if (sharedRequest !== previousRequest) {
          c.req.raw = sharedRequest;
        }
        try {
          await next();
        } finally {
          c.req.raw = previousRequest;
        }
        const producedRes = c.res;
        const captured = await captureResponseSnapshot(producedRes, method, options);
        leaderHeaders = captured.leaderHeaders;
        // Never cache untouched placeholder responses or a stale response written
        // back onto `c.res` when this middleware already returned early.
        if (producedRes === priorRes || producedRes === returnedResponse) {
          uncacheableSnapshots.add(captured.snapshot);
        }
        return captured.snapshot;
      },
      resolveWebShieldOptions(request, options, extraArgs),
    );

    returnedResponse = buildResponseFromSnapshot(
      result,
      method,
      headerName,
      debugHeaders,
      leaderHeaders,
    );
    c.res = returnedResponse;
  };
}

/**
 * Wraps an Express/Connect JSON route handler with `StampedeShield` coalescing,
 * SWR caching, `X-Cache` headers, and automatic client-disconnect cancellation.
 *
 * @remarks
 * Methods outside `options.methods` (default `GET`/`HEAD`) invoke `handler`
 * directly without caching. Errors thrown while the response is still open
 * are forwarded to `next(error)`.
 *
 * @param shield - `StampedeShield<T>` instance storing the JSON payload.
 * @param handler - Express route loader receiving `(req, signal)` and returning payload `T`.
 * @param options - Optional HTTP caching, keying, status code, and header settings.
 * @returns Express `(req, res, next)` middleware handler.
 *
 * @example
 * ```ts
 * app.get(
 *   '/users/:id',
 *   withExpressShield(shield, (req, signal) => loadUser(req.params.id, signal), {
 *     ttlMs: 30_000,
 *   }),
 * );
 * ```
 */
export function withExpressShield<
  T,
  Req extends ExpressRequestLike = ExpressRequestLike,
  Res extends ExpressResponseLike = ExpressResponseLike,
>(
  shield: StampedeShield<T>,
  handler: (req: Req, signal: AbortSignal) => Promise<T> | T,
  options: ExpressShieldOptions<Req, T> = {},
): (req: Req, res: Res, next: ExpressNextLike) => Promise<void> {
  const allowedMethods = normalizeMethods(options.methods);
  const headerName = options.headerName ?? DEFAULT_HEADER_NAME;
  const debugHeaders = options.debugHeaders ?? false;
  const statusCode = options.statusCode ?? 200;
  const baseShieldOptions = stripNodeOptions(options);

  return async (req: Req, res: Res, next: ExpressNextLike): Promise<void> => {
    const { signal, cleanup } = attachCloseAbort(res, req.signal);
    const sendJson = (value: T): void => {
      if (typeof res.status === 'function' && typeof res.json === 'function') {
        res.status(statusCode).json?.(value);
        return;
      }
      if (typeof res.json === 'function') {
        res.json(value);
        return;
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end?.(JSON.stringify(value));
    };

    try {
      const method = (req.method ?? 'GET').toUpperCase();
      if (!allowedMethods.has(method)) {
        const value = await handler(req, signal);
        if (res.writableEnded === true || signal.aborted) {
          return;
        }
        sendJson(value);
        return;
      }

      const key = resolveRequestKey(method, req.originalUrl ?? req.url ?? '/', options.key, req);
      const result = await shield.getOrSetWithMeta(
        key,
        (loaderSignal) => Promise.resolve(handler(req, loaderSignal)),
        { ...baseShieldOptions, signal },
      );

      if (res.writableEnded === true || signal.aborted) {
        return;
      }

      if (!debugHeaders) {
        res.setHeader(headerName, statusToHeader(result.status));
      } else {
        for (const [name, value] of collectResponseHeaders(result, headerName, debugHeaders)) {
          res.setHeader(name, value);
        }
      }
      sendJson(result.value);
    } catch (error) {
      if (!signal.aborted) {
        next(error);
      }
    } finally {
      cleanup();
    }
  };
}

/**
 * Wraps a Fastify route handler with `StampedeShield` coalescing, SWR caching,
 * `X-Cache` headers, and automatic client-disconnect cancellation.
 *
 * @remarks
 * Methods outside `options.methods` (default `GET`/`HEAD`) bypass caching and
 * invoke `handler` directly. When the client disconnects or the raw response has
 * already ended, the wrapper resolves with `undefined`, so Fastify sends nothing.
 *
 * @param shield - `StampedeShield<T>` instance storing the route payload.
 * @param handler - Fastify route loader receiving `(req, signal)` and returning payload `T`.
 * @param options - Optional HTTP caching, keying, and header settings.
 * @returns Fastify `(req, reply) => Promise<T>` route handler.
 *
 * @example
 * ```ts
 * fastify.get(
 *   '/users/:id',
 *   withFastifyShield(shield, (req, signal) => loadUser(req.url, signal), {
 *     ttlMs: 30_000,
 *   }),
 * );
 * ```
 */
export function withFastifyShield<
  T,
  Req extends FastifyRequestLike = FastifyRequestLike,
  Reply extends FastifyReplyLike = FastifyReplyLike,
>(
  shield: StampedeShield<T>,
  handler: (req: Req, signal: AbortSignal) => Promise<T> | T,
  options: FastifyShieldOptions<Req, T> = {},
): (req: Req, reply: Reply) => Promise<T> {
  const allowedMethods = normalizeMethods(options.methods);
  const headerName = options.headerName ?? DEFAULT_HEADER_NAME;
  const debugHeaders = options.debugHeaders ?? false;
  const baseShieldOptions = stripNodeOptions(options);

  return async (req: Req, reply: Reply): Promise<T> => {
    const { signal, cleanup } = attachCloseAbort(reply.raw, req.signal);
    const isClosed = (): boolean => reply.raw?.writableEnded === true || signal.aborted;
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      if (!allowedMethods.has(method)) {
        const value = await handler(req, signal);
        return isClosed() ? (undefined as T) : value;
      }

      const key = resolveRequestKey(method, req.url ?? req.raw?.url ?? '/', options.key, req);
      const result = await shield.getOrSetWithMeta(
        key,
        (loaderSignal) => Promise.resolve(handler(req, loaderSignal)),
        { ...baseShieldOptions, signal },
      );

      if (isClosed()) {
        return undefined as T;
      }

      if (!debugHeaders) {
        reply.header(headerName, statusToHeader(result.status));
      } else {
        for (const [name, value] of collectResponseHeaders(result, headerName, debugHeaders)) {
          reply.header(name, value);
        }
      }
      return result.value;
    } catch (error) {
      if (signal.aborted) {
        return undefined as T;
      }
      throw error;
    } finally {
      cleanup();
    }
  };
}

type WebShieldHelper = <Args extends unknown[]>(
  handler: (request: Request, ...args: Args) => Promise<Response> | Response,
  options?: WebShieldOptions,
) => (request: Request, ...args: Args) => Promise<Response>;

type HonoShieldHelper = <C extends HonoContextLike = HonoContextLike>(
  options?: WebShieldOptions,
) => HonoMiddlewareLike<C>;

type ExpressShieldHelper<T> = <
  Req extends ExpressRequestLike = ExpressRequestLike,
  Res extends ExpressResponseLike = ExpressResponseLike,
>(
  handler: (req: Req, signal: AbortSignal) => Promise<T> | T,
  options?: ExpressShieldOptions<Req, T>,
) => (req: Req, res: Res, next: ExpressNextLike) => Promise<void>;

type FastifyShieldHelper<T> = <
  Req extends FastifyRequestLike = FastifyRequestLike,
  Reply extends FastifyReplyLike = FastifyReplyLike,
>(
  handler: (req: Req, signal: AbortSignal) => Promise<T> | T,
  options?: FastifyShieldOptions<Req, T>,
) => (req: Req, reply: Reply) => Promise<T>;

/** Bindings returned when the shield stores HTTP response snapshots. */
export interface SnapshotHttpShield<T extends CachedResponseSnapshot> {
  shield: StampedeShield<T>;
  web: WebShieldHelper;
  hono: HonoShieldHelper;
  express: ExpressShieldHelper<T>;
  fastify: FastifyShieldHelper<T>;
}

/**
 * Bindings returned for any other payload: `express` and `fastify` pass `T`
 * through untouched, while `web` and `hono` need `CachedResponseSnapshot`.
 */
export interface DomainHttpShield<T> {
  shield: StampedeShield<T>;
  express: ExpressShieldHelper<T>;
  fastify: FastifyShieldHelper<T>;
}

/**
 * Creates a reusable HTTP helper bound to a `StampedeShield` instance and
 * shared route defaults (`ttlMs`, `staleTtlMs`, `softTimeoutMs`, `onCacheError`,
 * `waitUntil`, `headerName`, `debugHeaders`, `methods`).
 *
 * @remarks
 * `web` and `hono` are only offered when the shield stores
 * `CachedResponseSnapshot`; `express` and `fastify` work with any payload.
 * Per-route options override the shared `defaults`.
 *
 * @param shield - Shared `StampedeShield` instance backing all wrapped routes.
 * @param defaults - Default shield and HTTP options merged into each route wrapper.
 * @returns Framework-specific wrapper helpers bound to `shield`.
 *
 * @example
 * ```ts
 * const http = createHttpShield(shield, { ttlMs: 30_000, staleTtlMs: 60_000 });
 * export const GET = http.web(async () => Response.json({ ok: true }));
 * ```
 */
export function createHttpShield<T extends CachedResponseSnapshot>(
  shield: StampedeShield<T>,
  defaults?: HttpShieldBaseOptions<T>,
): SnapshotHttpShield<T>;
export function createHttpShield<T>(
  shield: StampedeShield<T>,
  defaults?: HttpShieldBaseOptions<T>,
): DomainHttpShield<T>;
export function createHttpShield<T>(
  shield: StampedeShield<T>,
  defaults: HttpShieldBaseOptions<T> = {},
) {
  return {
    shield,
    web: <Args extends unknown[]>(
      handler: (request: Request, ...args: Args) => Promise<Response> | Response,
      options: WebShieldOptions = {},
    ) =>
      withWebShield(
        shield as unknown as StampedeShield<CachedResponseSnapshot>,
        handler,
        { ...(defaults as unknown as WebShieldOptions), ...options },
      ),
    hono: <C extends HonoContextLike = HonoContextLike>(options: WebShieldOptions = {}) =>
      withHonoShield<C>(
        shield as unknown as StampedeShield<CachedResponseSnapshot>,
        { ...(defaults as unknown as WebShieldOptions), ...options },
      ),
    express: <
      Req extends ExpressRequestLike = ExpressRequestLike,
      Res extends ExpressResponseLike = ExpressResponseLike,
    >(
      handler: (req: Req, signal: AbortSignal) => Promise<T> | T,
      options: ExpressShieldOptions<Req, T> = {},
    ) => withExpressShield(shield, handler, { ...defaults, ...options }),
    fastify: <
      Req extends FastifyRequestLike = FastifyRequestLike,
      Reply extends FastifyReplyLike = FastifyReplyLike,
    >(
      handler: (req: Req, signal: AbortSignal) => Promise<T> | T,
      options: FastifyShieldOptions<Req, T> = {},
    ) => withFastifyShield(shield, handler, { ...defaults, ...options }),
  };
}
