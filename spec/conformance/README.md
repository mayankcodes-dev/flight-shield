# Cross-language conformance vectors

Each UTF-8 JSON file contains an array of independent cases. Use `id` to report
a mismatch. Read the expected values directly from the file. A port only needs
a JSON reader and its own implementation of the operation under test.

The TypeScript runner lives in `test/integration/conformance.test.ts`. From
the repository root, run `npm test -- test/integration/conformance.test.ts`
after `npm ci`. Add cases to the arrays to exercise them in the same run.

## serialize-key.json

Decode `input` using the following table, then compare the serialized string
with `expected` exactly, including quotes and type tags. Only the outer
descriptor has a `type` field with special meaning.

| `type` | Value to construct |
| --- | --- |
| `json` | The literal `value`, including any nested arrays and objects |
| `undefined` | The distinct undefined value |
| `number` | The binary64 value named by the string `-0`, `NaN`, `Infinity` or `-Infinity` |
| `bigint` | Parse the decimal string `value` directly as an arbitrary-precision integer |
| `date` | The UTC instant in the ISO 8601 string `value` |
| `regexp` | A regular expression with the given `source` and `flags` |
| `set` | A set populated from the JSON values in `value`, removing duplicates |
| `map` | A map populated from the `[key, value]` pairs in `value`, preserving key types |
| `self` | Create an empty object and point its property named by `key` back to that object |
| `shared` | Create a root with both properties in `keys` pointing to the same empty child |

Object keys sort in ascending UTF-16 code unit order. Sets sort by serialized
value and maps by the serialized key/value pair. Count object identities from
zero in traversal order. Revisiting an identity emits `ref:<index>`.

## http-key.json

Pass the raw `method` and `url` strings to the key function. Compare the result
to `expected`. Supplying a base URL before the call can erase leading slashes.
A target beginning with `//` keeps its prefix and path case. An absolute HTTP(S)
URL uses its normalized origin. Fragments are dropped.

Sort decoded query pairs by name and then value, retaining duplicates. Compare
UTF-16 code units directly, without locale rules. In the last two cases U+10000
starts with 0xD800 and sorts before U+E000. Encode the sorted pairs using the
form URL encoding rules (a space becomes `+`, a literal plus becomes `%2B`).

## stampede-shield.json

Use a fresh cache and one key for each case. Apply `options` to every read in
that case. All times are milliseconds. If present, insert `seed` before the
first step with a physical lifetime of `seed.staleExpiry - steps[0].nowMs`.
Exclude that initial insertion from the observed writes.

1. Advance the wall clock to `nowMs`. Keep it fixed through the step. A loader
   completes immediately, so its measured runtime is zero and its stored
   `deltaMs` is clamped to 1.
2. For `get`, use `randomValue` for the random draw and `load` as the loader's
   return value if called. Compare the returned `value`, `status` and
   `revalidated` with `result`. Drain any background refresh before advancing.
3. For `softPurge`, invalidate freshness and retain the previous stale deadline.
4. Compare the writes for this step with `expectedWrite`. A null value means
   zero writes. An object means exactly one write containing the four envelope
   fields and the physical storage duration `pxMs`.

For ordinary writes, `expiry = nowMs + ttlMs`, `staleExpiry = expiry + staleTtlMs`
and `pxMs = ttlMs + staleTtlMs`. At `expiry` a value is stale if the stale window
is still open. At `staleExpiry` it is a miss. Soft purge sets `expiry` to zero
and only keeps the remaining lifetime.

For a fresh entry with positive `beta`, XFetch starts a refresh when
`nowMs - max(1, deltaMs) * beta * ln(max(2^-52, randomValue)) >= expiry`.
A zero draw with zero recorded runtime gives roughly 36.04 ms of lead time
at `beta = 1`. The equality trace uses a draw of exp(-1) and a 5 ms runtime.
A fresh hit still returns the old value when it starts a background refresh.
