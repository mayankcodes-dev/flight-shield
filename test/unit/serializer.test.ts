import { describe, expect, it } from 'vitest';
import { serializeKey } from '../../src/serializer.js';

describe('serializeKey', () => {
  it('distinguishes primitive values with explicit type tags', () => {
    const tokens = [
      serializeKey(null),
      serializeKey(undefined),
      serializeKey('null'),
      serializeKey('undefined'),
      serializeKey(true),
      serializeKey('true'),
      serializeKey(false),
      serializeKey(1),
      serializeKey('1'),
      serializeKey(1n),
      serializeKey(0),
      serializeKey(-0),
      serializeKey(Number.NaN),
      serializeKey(Number.POSITIVE_INFINITY),
      serializeKey(Number.NEGATIVE_INFINITY),
    ];

    expect(new Set(tokens).size).toBe(tokens.length);
    expect(serializeKey(undefined)).toBe('undefined');
    expect(serializeKey(null)).toBe('null');
    expect(serializeKey(10092837492n)).toBe('bigint:10092837492n');
  });

  it('handles local and global Symbols distinctly', () => {
    const localSym = serializeKey(Symbol('token'));
    const globalSymA = serializeKey(Symbol.for('flight-shield:a'));
    const globalSymB = serializeKey(Symbol.for('flight-shield:b'));

    expect(localSym).toContain('symbol:Symbol(token)');
    expect(globalSymA).toBe('symbol:global:"flight-shield:a"');
    expect(globalSymA).not.toBe(globalSymB);
    expect(localSym).not.toBe(globalSymA);
  });

  it('distinguishes Date, Invalid Date, RegExp, and plain objects', () => {
    const d1 = serializeKey(new Date(100));
    const d2 = serializeKey(new Date(200));
    const invalidDate = serializeKey(new Date('invalid'));
    const r1 = serializeKey(/ab/g);
    const r2 = serializeKey(/ab/i);
    const emptyObj = serializeKey({});

    expect(d1).not.toBe(d2);
    expect(d1).not.toBe(emptyObj);
    expect(d1).toContain('date:');
    expect(invalidDate).toBe('date:Invalid Date');
    expect(r1).not.toBe(r2);
    expect(r1).not.toBe(emptyObj);
    expect(r1).toContain('regexp:');
  });

  it('preserves array order and distinguishes sparse holes from undefined', () => {
    const sparse = new Array<unknown>(3);
    sparse[1] = 'middle';
    const dense = [undefined, 'middle', undefined];

    expect(serializeKey(sparse)).not.toBe(serializeKey(dense));
    expect(serializeKey(sparse)).toContain('hole');
    expect(serializeKey([1, 2])).not.toBe(serializeKey([2, 1]));
  });

  it('serializes Set and Map deterministically regardless of insertion order', () => {
    expect(serializeKey(new Set(['b', 'a']))).toBe(serializeKey(new Set(['a', 'b'])));
    expect(serializeKey(new Set([1, '1']))).toContain('set:');
    expect(serializeKey(1)).not.toBe(serializeKey('1'));

    expect(serializeKey(new Map([['b', 2], ['a', 1]]))).toBe(
      serializeKey(new Map([['a', 1], ['b', 2]])),
    );
    expect(serializeKey(new Map<unknown, string>([[1, 'a']]))).not.toBe(
      serializeKey(new Map<unknown, string>([['1', 'a']])),
    );
    expect(serializeKey(new Map([[{ z: 1, a: 2 }, true]]))).toBe(
      serializeKey(new Map([[{ a: 2, z: 1 }, true]])),
    );
  });

  it('serializes nested objects, null-prototype objects, custom classes, and functions safely', () => {
    expect(serializeKey({ z: 1, nested: { b: 2, a: 3 }, a: 0 })).toBe(
      serializeKey({ a: 0, nested: { a: 3, b: 2 }, z: 1 }),
    );

    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { b: 2, a: 1 });
    expect(serializeKey(nullProto)).toBe(serializeKey({ a: 1, b: 2 }));

    class CustomBox {
      constructor(readonly value: number) {}
    }
    expect(serializeKey(new CustomBox(7))).toContain('"value":number:7');

    function namedHandler() {
      return 1;
    }
    Object.assign(namedHandler, { version: 2 });
    expect(serializeKey(namedHandler)).toContain('function:"namedHandler"');
    expect(serializeKey(namedHandler)).toContain('"version":number:2');
  });

  it('encodes unreadable property getters as unreadable instead of throwing', () => {
    const hostile: Record<string, unknown> = { ok: 1 };
    Object.defineProperty(hostile, 'explosive', {
      enumerable: true,
      get() {
        throw new Error('getter failed');
      },
    });

    const key = serializeKey(hostile);
    expect(key).toContain('"explosive":unreadable');
    expect(key).toContain('"ok":number:1');
  });

  it('handles circular and shared object references without stack overflow', () => {
    const circular: Record<string, unknown> = { name: 'node' };
    circular.self = circular;

    expect(() => serializeKey(circular)).not.toThrow();
    expect(serializeKey(circular)).toContain('ref:0');

    const shared = { id: 1 };
    const dag = { left: shared, right: shared };
    expect(serializeKey(dag)).toContain('ref:');
  });

  it('regression #32: distinguishes URL, URLSearchParams (order-independent), and ArrayBuffer instances', () => {
    expect(serializeKey(new URL('https://a.com/x'))).not.toBe(
      serializeKey(new URL('https://b.com/x')),
    );
    expect(serializeKey(new URL('https://a.com/x'))).toBe(
      serializeKey(new URL('https://a.com/x')),
    );

    expect(serializeKey(new URLSearchParams('b=2&a=1'))).toBe(
      serializeKey(new URLSearchParams('a=1&b=2')),
    );
    expect(serializeKey(new URLSearchParams('a=1'))).not.toBe(
      serializeKey(new URLSearchParams('a=2')),
    );

    expect(serializeKey(new Uint8Array([1, 2]).buffer)).not.toBe(
      serializeKey(new Uint8Array([3, 4]).buffer),
    );
    expect(serializeKey(new Uint8Array([1, 2]).buffer)).toBe(
      serializeKey(new Uint8Array([1, 2]).buffer),
    );

    // Duplicate keys in URLSearchParams sort by value, and identical sortKeys in Map hit tie branch (0)
    expect(serializeKey(new URLSearchParams('a=2&a=1'))).toBe(
      serializeKey(new URLSearchParams('a=1&a=2')),
    );
    expect(
      serializeKey(
        new Map([
          [{ x: 1 }, 'v'],
          [{ x: 1 }, 'v'],
        ]),
      ),
    ).toContain('map:{');
  });

  it('regression #48: distinguishes Error subclasses by name, message, cause, and custom fields', () => {
    expect(serializeKey(new Error('timeout'))).not.toBe(
      serializeKey(new TypeError('unauthorized')),
    );
    expect(serializeKey(new Error('timeout'))).not.toBe(
      serializeKey(new Error('timeout', { cause: new Error('inner') })),
    );
    expect(serializeKey(new Error('outer', { cause: new Error('a') }))).not.toBe(
      serializeKey(new Error('outer', { cause: new Error('b') })),
    );

    const withCode = Object.assign(new Error('denied'), { code: 'E_AUTH' });
    expect(serializeKey(withCode)).toContain('E_AUTH');
    expect(serializeKey(withCode)).not.toBe(serializeKey(new Error('denied')));
    expect(serializeKey(new Error('timeout'))).toBe(serializeKey(new Error('timeout')));
  });

  it('regression #48: distinguishes DataView and typed-array contents, offsets, and view types', () => {
    expect(serializeKey(new DataView(new Uint8Array([1, 2]).buffer))).not.toBe(
      serializeKey(new DataView(new Uint8Array([9, 8]).buffer)),
    );
    expect(serializeKey(new DataView(new Uint8Array([1, 2]).buffer))).toContain('dataview:');
    expect(serializeKey(new DataView(new Uint8Array([1, 2]).buffer))).toBe(
      serializeKey(new DataView(new Uint8Array([1, 2]).buffer)),
    );

    const buffer = new Uint8Array([1, 2, 3, 4]).buffer;
    expect(serializeKey(new Uint8Array(buffer, 0, 2))).not.toBe(
      serializeKey(new Uint8Array(buffer, 2, 2)),
    );
    expect(serializeKey(new Uint8Array(buffer, 0, 2))).toContain('uint8array:[1,2]');
    expect(serializeKey(new Uint8Array(buffer))).not.toBe(serializeKey(new Int32Array(buffer)));
  });

  it('regression #48: serializes Headers order-independently', () => {
    expect(serializeKey(new Headers({ b: '2', a: '1' }))).toBe(
      serializeKey(new Headers({ a: '1', b: '2' })),
    );
    expect(serializeKey(new Headers({ a: '1' }))).not.toBe(
      serializeKey(new Headers({ b: '2' })),
    );
    expect(serializeKey(new Headers({ a: '1' }))).toContain('headers:');

    // Duplicate header names (e.g. set-cookie) sort deterministically by value
    const h1 = new Headers([['set-cookie', 'b=2'], ['set-cookie', 'a=1']]);
    const h2 = new Headers([['set-cookie', 'a=1'], ['set-cookie', 'b=2']]);
    expect(serializeKey(h1)).toBe(serializeKey(h2));
  });

  it('regression #48: distinguishes boxed primitives by their value', () => {
    expect(serializeKey(new Number(1))).not.toBe(serializeKey(new Number(2)));
    expect(serializeKey(new String('a'))).not.toBe(serializeKey(new String('b')));
    expect(serializeKey(new Boolean(true))).not.toBe(serializeKey(new Boolean(false)));
    expect(serializeKey(new Number(1))).toBe(serializeKey(new Number(1)));
    expect(serializeKey(new Number(1))).toContain('boxed:number:1');
  });

  it('regression #88: serializes distinct SharedArrayBuffer payloads without collision', () => {
    const sab1 = new SharedArrayBuffer(4);
    new Uint8Array(sab1).set([1, 2, 3, 4]);
    const sab1Copy = new SharedArrayBuffer(4);
    new Uint8Array(sab1Copy).set([1, 2, 3, 4]);
    const sab2 = new SharedArrayBuffer(4);
    new Uint8Array(sab2).set([9, 8, 7, 6]);
    const ab = new Uint8Array([1, 2, 3, 4]).buffer;

    expect(serializeKey(sab1)).toBe('sharedarraybuffer:[1,2,3,4]');
    expect(serializeKey(sab1)).toBe(serializeKey(sab1Copy));
    expect(serializeKey(sab1)).not.toBe(serializeKey(sab2));
    expect(serializeKey(sab1)).not.toBe(serializeKey(ab));
    expect(serializeKey(new SharedArrayBuffer(0))).toBe('sharedarraybuffer:[]');
  });
});
