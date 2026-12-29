# Native gateway modules

The optional scanner observes JSON and WebSocket metadata. The JavaScript
gateway controls forwarding, routing and fallback. The publisher coordinates
usage writes between workers on the same host.

## Staging build and tests

Use a fresh checkout owned by the service account on Linux or macOS with
Rust 1.88 or newer, Cargo, a C11 compiler, zlib headers and Node 24 or newer.
Run from the repository root. Cargo uses no external crates. Go supplies
the compressor for the optional cross-language tests.

```sh
./rust/build.sh --enable
cargo test --manifest-path rust/Cargo.toml --locked --offline
node rust/test.cjs
node rust/test-client.cjs
node rust/test-usage.cjs
node rust/test-publish.cjs
node rust/ledger-tests/process-matrix.cjs
go build -o rust/parity/flate rust/parity/flate.go
node rust/parity/client-parity.cjs
node rust/parity/event-parity.cjs
node rust/parity/ws-parity.cjs
```

Omit `--enable` to build without writing the opt-in markers. The build
refuses to replace an enabled installation. Use a new staging directory
for updates. Test the candidate with the same architecture, operating
system and Node major version as the target. Keep the generated files
out of Git. The service account must own the rust directory, modules
and markers. Other users must have no write access. Each marker contains
the SHA-256 of its corresponding module and has mode 0600.

| Module | Opt-in marker |
| --- | --- |
| `hub_scan.node` | `hub-scan.enabled` |
| `hub_publish.node` | `hub-publish.enabled` |

Deploy a complete, verified directory before starting a new worker.
Never overwrite a mapped module. Check the inspector and usagePublisher
diagnostics for loaded modules and monitor faults and pending writes.
The scanner can fall back to JavaScript. If an enabled publisher fails
verification, startup stops to prevent a silent loss of coordination.

## Usage publisher

Each process prepares an update, then locks the ledger directory while
checking the saved version and replacing the file. Contention has a
12 ms retry budget per acquisition. The kernel releases the lock on
descriptor close or process exit. Bounded retries keep pending changes
in memory. A full queue, prolonged disk failure or forced exit can lose
pending increments. All processes must use the lock on the same local
filesystem. It cannot coordinate different hosts or older writers during
a rolling upgrade. Drain old writers before relying on the guarantee.
When rolling back, retain current ledgers and load the previous verified
code in a new process.

## Scanner interface

- `scanSkipped(view, offset, depth, inString, escape)` returns the next cursor with those four property names. The caller must already be inside a nested value, or inside a top-level string that it deliberately skips. The offset is the first unconsumed byte relative to this view. The scanner stops immediately after a nested closing delimiter returns to depth 1, after the quote ending a skipped top-level string, or at end of input. Pass continuation state to the next chunk with offset reset to zero. The scanner is incremental and deliberately has the same permissive delimiter handling as the existing metadata observer. It cannot validate JSON or decide permissions.
- `unmask(view, start, length, mask32LE, maskOffset)` returns a fresh Node Buffer containing the indicated bytes XORed with a repeating four-byte WebSocket mask. Pass the key as an unsigned 32-bit little-endian integer and the current key offset from 0 to 3. A call accepts 1 to 1,048,576 bytes. The gateway can use smaller pieces and skip decoding after collecting the relevant metadata. This helper is for the observer only. Forward the original wire bytes.
- `wsBatch(view, start, end, limit, version)` reads only complete unmasked server text frames beginning at a known frame boundary. The upper bound is exclusive. The gateway passes 1 until the first text event, then up to 255. The result is zero for unsupported input or a nonnegative exact integer containing wire bytes in bits 0–15, decoded bytes in bits 16–35 and an event tag above them. Tags 1–255 count consecutive delta frames. Tags 256–260 identify exactly one created, in-progress, completed, done or incomplete event respectively. Version 1 retains the generation 4 ABI. Version 2 also accepts nested ignored values before the type and tags 261–269 for output item, content part, output text, function argument, and reasoning summary events. Error events always use the original JavaScript preview. A scan never retains a partial frame or waits for another one. The observer ignores the native method if the startup probes fail or if `HUB_WS_BATCH=0` is set. A bad return value or an exception during a scan disables this method and resumes in JavaScript at the current byte.
- `wsClient(view, start, size, mask32LE, compressed)` takes payload bytes after a parsed frame header. A zero mask works for already unmasked input. It returns the model and decoded size for unambiguous creates. The empty model means the create omitted it, so JavaScript applies the usual previous-model fallback. A 512-byte uncompressed prefix can establish the fields of a split message, but only the completed frame triggers a turn. The inspector checks the full message length at completion.
- `wsEvent(view, start, size, 0, true)` takes one assembled compressed server message. A positive packed tag above the low 20 bits of decoded length identifies a known event. A tag of 1 means a delta. Single-event tags follow the table above.
- The two payload functions can return an independent decoded Buffer if they cannot safely classify a compressed message. JavaScript then applies the original parser and preview logic, without a second inflate. The numeric sentinel 524289 requires proof from zlib that the 512 KiB decoded cap was exceeded. Compressed payloads over 256 KiB stay outside the observer as before. None of these decisions alters the bytes that the gateway pipes. Set `HUB_WS_CLIENT=0` or `HUB_WS_EVENT=0` to disable those modules independently at worker startup. The event switch also restores the batch helper to version 1. `HUB_RUST_INSPECTOR=0` disables the whole addon.
- `wsBatchUsage(view, start, end, limit, out)` uses the version 2 batch format. `wsEventUsage(view, start, size, out, compressed)` accepts an assembled compressed message or a plain message up to 512 KiB. Their return values follow the existing batch and event formats. If a plain event cannot be classified the result is null. Workers using the original methods can keep using the same addon.
- The usage methods take an exclusive, nonoverlapping 16-byte Buffer or Uint8Array as `out`. Only a returned terminal tag (258–260) updates it. The four unsigned little-endian 32-bit words are input, output, cached input and total. A zero total means no usable report. A total of `0xffffffff` tells JavaScript to apply its normal parser. Never read the scratch buffer after a delta run, a nonterminal tag, an unknown event or a rejected call.
- These methods read `response.usage` directly from the decoded terminal event. They check object boundaries, count limits and optional totals. Escaped keys, duplicate fields of interest, unusual number syntax, deeply nested values and chat-style reports defer to JavaScript. Cached input and reasoning output are already included in their respective totals. The caller still decides whether to record the turn.
- All methods accept an ordinary, unshared, nonempty Buffer or Uint8Array. The caller must own the input exclusively during the call. The gateway excludes resizable, detached and shared buffers. On unsupported input the helpers return null. If native validation fails, the caller can retry the untouched input from its original state in JavaScript.

## Boundaries

The scanner walks eight bytes at a time through string bodies and tests the parity of backslashes only at quotes and chunk boundaries. The skipped-value scanner uses constant memory and no recursion. The separate usage parser checks ignored JSON values with a bounded nesting depth of 48. Mask removal uses safe word operations and writes to a separate Node-owned allocation. The Node-API adapter borrows the input only during each synchronous call. The zlib adapter receives separate bounded scratch arrays. The Node-API adapter checks argument types and ranges, revalidates the input view after output allocation, and borrows data only during Rust computation. It defines own data properties for the cursor so inherited setters cannot run. Native panics are caught before returning to C. Process-level faults and resource exhaustion still require process supervision.

Tests exercise deterministic randomized parity against a byte-at-a-time scanner, chunk boundaries, invalid cursors, all mask offsets, partial words, malformed arguments, input immutability, unshared view bounds, worker isolation and inherited setters. Evaluate speed with actual gateway tests on representative request sizes and field order. The observer uses a generic JavaScript path on unrecognized input.


A server frame in the batch path must have at most 4,096 bytes on the wire before headers and must decode to at most 4,096 bytes. Compression uses independent RFC 7692 messages. A single stored block can be read directly after checking the inverted length. For other messages the adapter appends the sync-flush tail to a copy, initializes raw inflate with a bounded output buffer, then discards the state. Both native and JavaScript observers assume independent compression contexts. Unrecognized events and unsupported inputs return to the existing observer. A batch covers at most 65,535 wire bytes. Only the internal responses observer uses the grouped events. Public frame callbacks continue to see one preview per message.
