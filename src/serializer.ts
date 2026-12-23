type SerializerContext = {
  references: WeakMap<object, number>;
  nextReference: number;
};

function quote(value: string): string {
  return JSON.stringify(value);
}

function compareSerialized(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function createSortKey(value: unknown): string {
  return serialize(value, {
    references: new WeakMap<object, number>(),
    nextReference: 0,
  });
}

function serializePrimitive(value: unknown): string | undefined {
  if (value === null) {
    return 'null';
  }
  switch (typeof value) {
    case 'undefined':
      return 'undefined';
    case 'string':
      return `string:${quote(value)}`;
    case 'boolean':
      return `boolean:${value}`;
    case 'number':
      if (Number.isNaN(value)) {
        return 'number:NaN';
      }
      if (Object.is(value, -0)) {
        return 'number:-0';
      }
      if (value === Infinity) {
        return 'number:Infinity';
      }
      if (value === -Infinity) {
        return 'number:-Infinity';
      }
      return `number:${value}`;
    case 'bigint':
      return `bigint:${value}n`;
    case 'symbol': {
      const globalName = Symbol.keyFor(value);
      return globalName === undefined
        ? `symbol:${String(value)}`
        : `symbol:global:${quote(globalName)}`;
    }
    default:
      return undefined;
  }
}

function serialize(value: unknown, context: SerializerContext): string {
  const primitive = serializePrimitive(value);
  if (primitive !== undefined) {
    return primitive;
  }
  if (typeof value === 'function') {
    return serializeObject(value, context, `function:${quote(value.name)}`);
  }
  return serializeObject(value as object, context);
}

function serializeObject(
  value: object,
  context: SerializerContext,
  prefix?: string,
): string {
  const existingReference = context.references.get(value);
  if (existingReference !== undefined) {
    return `ref:${existingReference}`;
  }

  const reference = context.nextReference;
  context.nextReference += 1;
  context.references.set(value, reference);

  if (prefix !== undefined) {
    return `${prefix}{${serializeEnumerableProperties(value, context)}}`;
  }

  if (Array.isArray(value)) {
    const values = Array.from({ length: value.length }, (_, index) =>
      Object.prototype.hasOwnProperty.call(value, index)
        ? serialize(value[index], context)
        : 'hole',
    );
    return `array:[${values.join(',')}]`;
  }

  if (value instanceof Error) {
    const cause = serialize(value.cause, context);
    return `error:{name:${quote(value.name)},message:${quote(value.message)},cause:${cause},properties:{${serializeEnumerableProperties(value, context)}}}`;
  }

  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isNaN(time)
      ? 'date:Invalid Date'
      : `date:${quote(value.toISOString())}`;
  }

  if (value instanceof RegExp) {
    return `regexp:${quote(value.source)}/${quote(value.flags)}`;
  }

  if (value instanceof URL) {
    return `url:${quote(value.href)}`;
  }

  if (value instanceof URLSearchParams) {
    const sorted = Array.from(value.entries()).sort((left, right) =>
      left[0] === right[0]
        ? compareSerialized(left[1], right[1])
        : compareSerialized(left[0], right[0]),
    );
    return `urlsearchparams:${quote(new URLSearchParams(sorted).toString())}`;
  }

  if (typeof Headers !== 'undefined' && value instanceof Headers) {
    const entries = Array.from(value.entries()).sort((left, right) =>
      left[0] === right[0]
        ? compareSerialized(left[1], right[1])
        : compareSerialized(left[0], right[0]),
    );
    return `headers:{${entries
      .map(([name, entryValue]) => `${quote(name)}=>${quote(entryValue)}`)
      .join(',')}}`;
  }

  if (value instanceof ArrayBuffer) {
    const bytes = new Uint8Array(value);
    return `arraybuffer:[${Array.from(bytes).join(',')}]`;
  }

  if (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) {
    const bytes = new Uint8Array(value);
    return `sharedarraybuffer:[${Array.from(bytes).join(',')}]`;
  }

  if (ArrayBuffer.isView(value)) {
    const tag = Object.prototype.toString.call(value).slice(8, -1).toLowerCase();
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return `${tag}:[${Array.from(bytes).join(',')}]`;
  }

  if (
    value instanceof Number ||
    value instanceof String ||
    value instanceof Boolean
  ) {
    return `boxed:${serialize(value.valueOf(), context)}`;
  }

  if (value instanceof Map) {
    const entries = Array.from(value.entries())
      .map(([key, entryValue]) => ({
        key,
        entryValue,
        sortKey: `${createSortKey(key)}=>${createSortKey(entryValue)}`,
      }))
      .sort((left, right) => compareSerialized(left.sortKey, right.sortKey));

    return `map:{${entries
      .map(({ key, entryValue }) => `${serialize(key, context)}=>${serialize(entryValue, context)}`)
      .join(',')}}`;
  }

  if (value instanceof Set) {
    const values = Array.from(value, (entryValue) => ({
      entryValue,
      sortKey: createSortKey(entryValue),
    })).sort((left, right) => compareSerialized(left.sortKey, right.sortKey));

    return `set:[${values.map(({ entryValue }) => serialize(entryValue, context)).join(',')}]`;
  }

  if (isPlainObject(value)) {
    return `object:{${serializeEnumerableProperties(value, context)}}`;
  }

  const tag = Object.prototype.toString.call(value).slice(8, -1);
  return `${tag.toLowerCase()}:{${serializeEnumerableProperties(value, context)}}`;
}

function serializeEnumerableProperties(value: object, context: SerializerContext): string {
  return Object.keys(value)
    .sort()
    .map((key) => {
      try {
        return `${quote(key)}:${serialize((value as Record<string, unknown>)[key], context)}`;
      } catch {
        return `${quote(key)}:unreadable`;
      }
    })
    .join(',');
}

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Serializes a value into a deterministic, type-tagged cache key.
 *
 * @remarks
 * Handles primitives (including `undefined`, `NaN`, `-0`, `±Infinity`, `bigint`,
 * and `symbol`), plain objects with sorted keys, `Map`/`Set` with deterministic
 * entry ordering, `Date`, `RegExp`, `URL`, `URLSearchParams`, `Headers`,
 * `Error`, typed arrays, `ArrayBuffer`, sparse arrays, and circular references.
 * Unreadable getters are serialized as `unreadable` rather than throwing.
 *
 * @param input - Any JavaScript value to convert into a stable cache key string.
 * @returns A deterministic, type-tagged string suitable for use as a cache or
 *   coalescing key.
 *
 * @example
 * ```ts
 * serializeKey({ b: 2, a: 1 }) === serializeKey({ a: 1, b: 2 }); // true
 * serializeKey(1) !== serializeKey('1'); // true
 * ```
 */
export function serializeKey(input: unknown): string {
  // Fast path: primitives never allocate cycle-tracking WeakMap state.
  const primitive = serializePrimitive(input);
  if (primitive !== undefined) {
    return primitive;
  }
  return serialize(input, {
    references: new WeakMap<object, number>(),
    nextReference: 0,
  });
}
