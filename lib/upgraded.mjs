/**
 * Which requests had their socket handed to `upgradeRawSocket()`, so that
 * `serve()` knows not to write an HTTP response into it. Internal: shared by
 * `serve.mjs` and `lib/websocket.mjs`, not a package export.
 *
 * The value is the `WebSocket`, or `null` when the handshake was refused.
 *
 * @type {WeakMap<import('http').IncomingMessage, import('ws').WebSocket | null>}
 */
export const upgraded = new WeakMap();
