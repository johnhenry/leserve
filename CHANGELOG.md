# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project will adhere to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) once it reaches 1.0.0.

## [0.1.3] - 2026-12-30

### Changed

- Requires `@johnhenry/webwire` `^0.1.2` (was `^0.1.0`), for the two fixes below.

### Fixed

- A response with a `trailer` header that cannot have trailers is sent without
  that header ([#20](https://github.com/johnhenry/leserve/issues/20)). Before,
  `HEAD`, 204 and 304 got a 500, and with a `content-length` or an HTTP/1.0
  client a `GET` could stay without an answer.
- A streamed response that Node refuses to send, for example because of an
  invalid reason phrase, gets a 500. Before, the client waited forever.

## [0.1.2] - 2026-12-30

Changes are in commits `0207ff9` and `a245b52`.

### Fixed

- A WebSocket connection that fails (an invalid frame, a message over the size
  limit of `ws`) is closed without affecting the rest of the server. An `error`
  listener on the socket is optional now; it is called as before. This applies to
  `onWebSocket()` and `upgradeRawSocket()`, and to packages built on them.
- An `onWebSocket()` handler that throws or rejects, or a request handler that
  fails or returns something else than `WEBSOCKET_UPGRADE_RESPONSE` after
  `upgradeRawSocket()`, gets its socket closed with code `1011` and the error
  logged. Before, an HTTP response was written into the WebSocket, and the
  rejection of an async `onWebSocket()` handler was not handled.
- The error response for a response that cannot be sent no longer carries the
  headers or the reason phrase of that response. Before, those could make it fail
  too, and that was not caught: a response with a `trailer` header, which HEAD
  and HTTP/1.0 cannot have, ended the process.
- An error with a `status` whose `message` is not a string, such as the list of a
  validation error, is answered with that status and the message as text. It ended
  the process before. Any other value a handler throws gets a 500.

## [0.1.1] - 2026-12-25

Changes are in PR [#12](https://github.com/johnhenry/leserve/pull/12).

### Added

- TypeScript declarations for every export. `@types/ws` is now a dependency,
  because the declarations expose `ws`'s `WebSocket`. This replaces the unshipped
  and inaccurate `types/types.d.ts`.
- CLI `-h/--help` and `--version`.
- `buffer()` accepts `{ limit }`.

### Changed

- Requires `@johnhenry/webwire` `^0.1.0` (was `^0.0.0`).
- The `finished` promise returned by `serve()` now rejects on a server error such
  as a port in use, so it can be caught. Unhandled, it still ends the process,
  unless the caller has its own `error` listener on the server (as
  `@johnhenry/servable`'s `onError` does).
- Error responses written by `serve()` are sent as `text/plain` with `nosniff`.
- `theres-waldo` is no longer a dependency; only the unpublished demo used it.

### Fixed

- A `statusText` is sent, `request.url` is `https:` on an HTTPS server, and a
  HEAD request to a streaming body no longer hangs (via webwire 0.1.0).
- `request.signal` aborts when the client disconnects.
- An already-aborted `signal` option no longer starts the server.
- `buffer()` honours `limit`, and `limit: 0` is no longer ignored.
- Invalid JSON read with `json()` is a 400 instead of a 500.
- `testHandler` no longer turns `URLSearchParams`, `Blob` or stream bodies into
  JSON.
- CLI: absolute handler paths work; load failures, missing exports, bad
  arguments and listen errors are reported instead of exiting silently or
  printing a stack trace for usage errors.
- `basicAuth` and `bearerAuth` match the scheme name case-insensitively.
- `json()`, `text()` and `buffer()` with a `limit` no longer read a request that
  has no `body` stream as empty. Older Firefox (159, for one) has no `Request.prototype.body`, so a
  JSON body there was parsed as an empty string. Such a body is now read with
  `arrayBuffer()` and measured against the limit
  ([#13](https://github.com/johnhenry/leserve/issues/13)).

## [0.1.0] - 2026-09-28

### Changed

- **`toWebRequest()`, `toWebResponse()`, and `serve.mjs`'s own Web-`Response`-to-`ServerResponse`
  write-out logic moved to the new `@johnhenry/webwire` package.** A real,
  independent duplicate of the first and third turned up in
  `@johnhenry/dialback` (with a real correctness gap in its version of the
  write-out logic: silently-dropped multi-value headers), alongside
  `@johnhenry/servant` already depending on `@johnhenry/leserve` *just* for
  `toWebRequest` -- together, the signal that this conversion logic had
  outgrown living inside a server package. `lib/node-request.mjs`,
  `lib/node-to-web.mjs`, and `lib/trailers.mjs` are now thin re-exports of
  webwire's equivalents, kept at their original paths so nothing depending
  on `@johnhenry/leserve/node-request` (servant) or
  `@johnhenry/leserve/node-to-web`/`@johnhenry/leserve/trailers` needs to
  change. `serve.mjs` itself now calls webwire's `writeWebResponse()`
  directly instead of its own ~85-line inline version -- behavior is
  unchanged (same tests, unmodified, all still pass), see
  `@johnhenry/webwire`'s own README for the full API.

### Added

- **Restored `@johnhenry/leserve/node-to-web`** (`toWebResponse(nodeRes, body?)`), a genuine migration gap closed. This capability existed in the pre-`@johnhenry` scoping `leserve` package (`node-to-web.mjs`) but was dropped somewhere during the move to `@johnhenry/leserve` -- it was never re-added anywhere, under this or any other name. The gap only surfaced while porting a downstream consumer, `prism` (an HTTP request inspector/proxy), into the `@johnhenry` family: it imports `toWebResponse` from `leserve/node-to-web` to convert the raw Node `IncomingMessage` client responses it receives while proxying (from `http.request()`/`https.request()`) into Web `Response` objects, and that subpath simply didn't exist. It is the mirror image of the existing `@johnhenry/leserve/node-request` (`toWebRequest()`) -- that converts an *inbound* server-side `IncomingMessage` into a `Request`, the same conversion `serve()` itself already used internally; this converts the *response* `IncomingMessage` Node hands back from an *outbound* client request into a `Response`, which `serve()` had no equivalent of internally since it never makes outbound requests. Originally ported as new code at `lib/node-to-web.mjs`; now (see "Changed" above) a thin re-export of `@johnhenry/webwire`'s `toWebResponse()`, kept at this same path.

## [0.0.1] - 2026-09-26

### Fixed

- **`basicAuth` mis-decoded any username/password containing a non-ASCII character**: it decoded the `Authorization: Basic` base64 payload with `atob()` alone, which returns a *Latin-1* binary string (one byte per code unit), not UTF-8 text. RFC 7617 defaults Basic Auth credentials to UTF-8 unless a `charset` is explicitly negotiated, so an accented letter or emoji in a credential (e.g. `café🎉`) round-tripped as mangled garbage (`cafÃ©ð...`) instead of the original string, silently breaking `validate()` comparisons for real-world non-ASCII users. Fixed by re-decoding `atob()`'s raw bytes with `TextDecoder("utf-8")` (`Uint8Array.from(atob(...), c => c.charCodeAt(0))` fed to the decoder) before splitting on `:`. A malformed/non-UTF-8 payload now still correctly falls through to the existing 401 path (decoder is `fatal: true`).

## [0.0.0] - 2026-09-19

### Changed (breaking)

- **Renamed the package from unscoped `leserve` to `@johnhenry/leserve`**, adopting it into the `@johnhenry` npm scope. Version restarts at `0.0.0` (it was already at `0.0.0` unscoped, so this isn't a downgrade -- just a new home). Added `publishConfig`, CI, and publish workflows for the scoped package, matching the rest of the `@johnhenry/*` family. The GitHub repository was intentionally kept as `serve-cold` rather than renamed to match the new package name -- **superseded 2026-09-21: the GitHub repository has since been renamed to `leserve` to match, so `repository`/`bugs`/`homepage` in `package.json` and the CI badge in README.md now point at `github.com/johnhenry/leserve`.**

### Removed

- **`controls.mjs` + `event.mjs` (the `leserve/controls`/`leserve/event` API) have moved to a new, separate package, [`@johnhenry/servant`](https://github.com/johnhenry/servant).** This package's README and this CHANGELOG had already been framing `controls`/`event` as a "separate, incompatible" server implementation living alongside the recommended `serve()` for several releases — this makes that split real at the package boundary. `serve()` (this package's `main`/`.` export) is now the only server implementation `leserve` ships. The `./controls` and `./event` `exports` entries, and the `--events`/`-E` CLI flag (`serve-cold.mjs`'s `caseEvents()`), are gone; `@johnhenry/servant` depends on `leserve` only for `leserve/node-request`, which is unaffected. If you were using `controls`/`event`, install `@johnhenry/servant` and update your imports from `leserve/controls`/`leserve/event` to `@johnhenry/servant`/`@johnhenry/servant/event`.

### Fixed

- **Any unhandled route/middleware/fetch-event error crashed the whole process** (pre-existing, confirmed present before this changeset): `controls.mjs` emitted `"error"` on its internal `EventEmitter` with no default listener registered anywhere. Node specifically re-throws an `"error"` event that has no registered listener, so any thrown error in a `controls`/`event`-based app was a guaranteed process crash, not an edge case. Added a permanent no-op default listener.
- **A single malformed request crashed the server**: request-target parsing (building the Web `Request` from Node's raw `IncomingMessage`) happened outside both `serve.mjs`'s and `controls.mjs`'s try/catch, so a request Node's HTTP parser lets through but `new URL()` rejects (e.g. a malformed request-target) threw uncaught and took down the process. Now caught and returns 400; also stopped silently falling back to hostname `"undefined"` when `Host` is missing.
- **Multi-value response headers were silently dropped**: iterating a `Headers` object with repeated names (e.g. multiple `Set-Cookie` set via `.append()`) yields one pair per occurrence, but both servers wrote them through a mechanism that overwrites same-named entries — so only the last value of any repeated header ever reached the client.
- **Stream errors mid-response crashed the process**: response bodies piped via `.pipe()` don't forward stream errors, so an upstream `ReadableStream` error partway through a response crashed the process via an unhandled `'error'` event. Switched to `stream.pipeline()`.
- Thrown errors' `.status` (e.g. the new 400 above, or `body.mjs`'s existing 413) were ignored in both servers' catch blocks and flattened to a generic 500.
- **`body.mjs`'s `limit` option didn't actually limit anything**: `json()`/`text()` fully buffered the request body (`request.arrayBuffer()`) before ever checking the configured size limit, defeating the entire point of a limit for a DoS-sized payload. Rewrote to stream and count bytes, aborting as soon as the limit is exceeded.
- `auth.mjs`: a malformed (non-base64) `Authorization: Basic` header made `atob()` throw, surfacing as a 500 instead of a 401; a colon-less decoded payload was also silently mis-sliced. Both paths now correctly return 401.
- **`gen-random-port.mjs` could hand back a port already in use**: it blindly guessed a random port with zero collision checking, which produced real `EADDRINUSE`-class collisions under concurrent use. Rewrote to bind port 0 and read back the OS-assigned port.
- `serve(handler, options)` silently dropped `options` when the handler was passed first — meaning the README's own primary usage example never actually honored `port`. `serve()` now accepts both `(handler, options)` and `(options, handler)` argument orders.
- `onWebSocket()` built `new Response(null, { status: 101 })` to signal "don't write a body" on upgrade, but the Fetch spec's `Response` constructor rejects status 101 — every WebSocket upgrade crashed the handler. Now returns a plain `{ status: 101 }` sentinel, which is all `serve()`'s dispatcher actually reads.
- `package.json`'s `bin.leserve` pointed at a nonexistent `leserve.mjs`; fixed to point at the real CLI file, `serve-cold.mjs`. Added `serve-cold.mjs`, `compose.mjs`, and `lib/` to the `files` array (previously silently omitted from `npm pack`/`publish`); added a `./compose` exports entry (existed but was undocumented/unexported).
- Fixed a real hang in the test suite: server-backed tests weren't guaranteed to run their cleanup (`stop()`) on assertion failure, and combined with an inherent connect-before-listen race, an occasional failure under load could skip cleanup and hang `npm test` forever. Also fixed the underlying HTTPS test that was throwing before its own cleanup ran (mismatched `undici` versions between the imported `Agent` and the global `fetch`).
- `leserve/events` (a typo in the README) corrected to the real subpath, `leserve/event`.
- `onWebSocket()` created a fresh `new WebSocketServer({ noServer: true })` on every single upgrade when this was first factored out into `upgradeRawSocket()` (see Added, below) -- `{ noServer: true }` mode is meant to be one shared instance handling every `handleUpgrade()` call, the same way the original inline `onWebSocket()` already did it. The per-call version had a real, reproducible side effect: it broke a plain non-WebSocket `fetch()` made against the *same server* later in the same test run (`ECONNREFUSED`) -- found immediately by `test-serve.mjs`, not by reasoning about it. Fixed by moving the `WebSocketServer` back to being created once, at module scope.
- `onListen`'s reported `port` echoed back the literal value passed in `options.port` -- for the common `port: 0` ("give me any free port") case, callers got told `0` instead of the port the OS actually bound. Now reads `server.address().port`.
- Four `test-serve.mjs` cases called raw `serve()` and connected immediately afterward instead of using the already-established `serveReady()` helper (which exists specifically because `server.listen()` completes asynchronously) -- a real, reproducible flake, not theoretical: repeated runs failed with `ECONNREFUSED` roughly 40-60% of the time across different tests in the file, not just one. All four now wait for `onListen` before connecting (one, which specifically tests the `(options, handler)` call order `serveReady()` doesn't support, waits on `onListen` directly instead of via the helper).
- While adding trailer support (see Added, below): `node:stream`'s callback-style `pipeline()` does *not* accept an options object as a positional argument the way `.pipe()` does -- its last positional argument must be the callback itself, so `pipeline(source, dest, { end: false }, callback)` silently treated `{ end: false }` as another stream to pipe *through*, which fails immediately (every response streamed this way 500'd). Switched to `stream/promises`'s `pipeline()`, whose documented signature genuinely supports `{ end: false }` as its final argument.
- `res.addTrailers()` reads an object's own-enumerable properties -- handing it a `Headers` instance directly (which keeps its entries behind an iterator, not plain properties) silently sent zero trailers, no error. Fixed by converting to a plain object first.

### Changed

- De-duplicated the Node `IncomingMessage` → Web `Request` conversion, previously copy-pasted near-verbatim in both `serve.mjs` and `controls.mjs`, into a shared `lib/node-request.mjs`.
- `onWebSocket()`'s handshake-completion logic extracted into `upgradeRawSocket()` (see Added) -- `onWebSocket()` is now sugar over it, and it's now `async` (`wss.handleUpgrade()` is inherently callback-based; awaiting it before returning the upgrade response is more correct than the previous fire-and-return timing, and costs nothing on any runtime).

### Added

- `lib/websocket.mjs`, published as `leserve/websocket`: `upgradeRawSocket(raw)` and the `WEBSOCKET_UPGRADE_RESPONSE` sentinel, the primitive `onWebSocket()` is built on. For a caller that wants to decide *inline*, inside a single request handler, whether to upgrade -- rather than via `onWebSocket()`'s outer-middleware-wrapping-the-whole-server shape (`@johnhenry/servable`'s `upgradeWebSocket()` does exactly this, across every runtime it supports, not just Node).
- `lib/node-request.mjs`'s `toWebRequest` is now a public export, `leserve/node-request` -- previously internal-only. Lets another package's own Node HTTP bridge (again, `@johnhenry/servable`'s Node adapter) speak the exact same `Request` shape (including the `.raw` attachment `upgradeRawSocket` needs) without reimplementing the conversion.
- `lib/trailers.mjs`, published as `leserve/trailers`: `setTrailers(response, trailers)`/`getTrailers(response)`. HTTP trailers aren't part of the Fetch `Response` model at all, so there's no `response.trailers` to set -- `setTrailers` attaches them to a `Response` a handler is returning (accepting a `Promise`, so a value computed *from* the streamed body -- a running checksum, `Server-Timing` -- is supported); `serve()` checks for them after the body finishes and transmits them via `res.addTrailers()`.
- `test-serve.mjs`: real test coverage for `serve.mjs`, `body.mjs`, `auth.mjs`, and `compose.mjs`, none of which had any direct tests before.
- README: a "Which API should I use?" section contrasting `serve()` (recommended default) with `controls`/`event` (batteries-included); documentation for `onWebSocket()` and `compose()` (previously undocumented); corrected the "Global Types" section (`Request`/`Response`/etc. are plain Node globals, not something leserve adds — only `leserve/event` actually adds `addEventListener`/`removeEventListener`).

### Removed

- README docs for a `leserve/node-to-web` / `toWebResponse` export that never existed anywhere in this repo's git history.
