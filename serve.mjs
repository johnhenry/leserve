import http from "http";
import https from "https";
import { toWebRequest, writeWebResponse } from "@johnhenry/webwire";
import { upgradeRawSocket, WEBSOCKET_UPGRADE_RESPONSE } from "./lib/websocket.mjs";
import { upgraded } from "./lib/upgraded.mjs";

const logError = (what, error) => {
  try {
    console.error(what, error);
  } catch {
    console.error(what, "a value that cannot be shown");
  }
};

/** Logs what a handler, or sending its response, failed with, and answers the client. */
const answerError = (error, request, req, res) => {
  // The client went away and the handler gave up because of it: there
  // is nobody to answer and nothing worth reporting.
  if (
    request?.signal.aborted &&
    (error === request.signal.reason || error?.name === "AbortError")
  ) {
    res.destroy();
    return;
  }
  logError("Error handling request:", error);
  if (upgraded.has(req)) {
    // The socket speaks WebSocket now (or `ws` has answered already):
    // an HTTP response would arrive as broken frames.
    upgraded.get(req)?.close(1011);
    return;
  }
  if (res.headersSent) {
    res.destroy(error);
    return;
  }
  // Prefer a tagged status from the error (e.g. the 400 thrown by
  // `toWebRequest()` for a malformed URL, or a 413 thrown by
  // `body.mjs`'s `json()`/`text()` for an oversized payload) so those
  // don't get flattened into a generic 500.
  let status = 500;
  let text = "Internal Server Error";
  try {
    const tagged = error?.status;
    if (Number.isInteger(tagged) && tagged >= 400 && tagged <= 599 && tagged !== 500) {
      // Not always a string: validation errors often have a list here.
      text = String(error.message || "Error");
      status = tagged;
    }
  } catch {
    // It cannot be read: a plain 500.
  }
  // What the failed response had set must not end up on this one: a
  // `content-length` that is not true, or a reason phrase that Node refuses.
  for (const name of res.getHeaderNames()) res.removeHeader(name);
  res.statusMessage = undefined;
  res.statusCode = status;
  // The message can echo request input (e.g. a JSON syntax error),
  // so don't leave the browser to guess the type.
  res.setHeader("content-type", "text/plain; charset=utf-8");
  res.setHeader("x-content-type-options", "nosniff");
  res.end(text);
};

export const serve = (handlerOrOptions, maybeHandler) => {
  let options = {};
  let handler;

  // Accept both `serve(options, handler)` (Deno.serve-style) and
  // `serve(handler, options)` so the primary README example — which shows
  // the handler first — actually works.
  if (typeof handlerOrOptions === "function") {
    handler = handlerOrOptions;
    if (maybeHandler && typeof maybeHandler === "object") {
      options = maybeHandler;
    }
  } else {
    options = handlerOrOptions || {};
    handler = maybeHandler;
  }
  if (!handler) {
    handler = options.handler;
  }
  const { port = 8000, hostname = "localhost", cert, key } = options;
  const server =
    cert && key ? https.createServer({ cert, key }) : http.createServer();
  server.on("request", async (req, res) => {
    let request;
    try {
      // Converting the raw request can itself throw (e.g. a malformed
      // request-target that Node's HTTP parser lets through but isn't a
      // valid URL) — this must happen *inside* the try block. Previously
      // it ran before this try/catch, so a single malformed request threw
      // an uncaught exception that crashed the whole process.
      // `res` makes `request.signal` abort when the client disconnects.
      request = toWebRequest(req, { attachRaw: true, res });

      const context = {
        remoteAddress: req.socket?.remoteAddress,
        raw: req,
        state: new Map(),
      };

      const response = await handler(request, context);

      if (upgraded.has(req) && response?.status !== 101) {
        throw new TypeError(
          "The request was upgraded to a WebSocket, so its handler must return WEBSOCKET_UPGRADE_RESPONSE"
        );
      }

      // status, headers (incl. multi-value like Set-Cookie), trailers, and
      // every body shape a handler might return -- see @johnhenry/webwire's
      // README for the full behavior. Also handles the `response.status ===
      // 101` (WebSocket upgrade) case by returning without touching `res`.
      await writeWebResponse(response, res);
    } catch (error) {
      // An application can throw anything, also a value that throws when it
      // is read or logged. Nothing catches what is thrown from here on, and
      // it would end the process.
      try {
        answerError(error, request, req, res);
      } catch {
        if (upgraded.has(req)) upgraded.get(req)?.terminate();
        else res.destroy();
      }
    }
  });

  // Resolves when the server closes; rejects if it fails (e.g. the port is
  // in use). A rejection nobody handles still ends the process, unless the
  // caller handles the server's "error" event itself.
  let _finished;

  if (options.signal?.aborted) {
    // An "abort" listener would never fire, so don't listen at all.
    _finished = Promise.resolve();
  } else {
    _finished = new Promise((resolve, reject) => {
      server.on("close", resolve);
      server.on("error", (error) => {
        if (server.listenerCount("error") > 1) _finished.catch(() => {});
        reject(error);
      });
    });

    options.signal?.addEventListener("abort", () => {
      server.close();
    });

    server.listen(port, hostname, () => {
      if (typeof options.onListen === "function") {
        // `port: 0` (an ephemeral port, requested by callers that want the
        // OS to assign one) was being echoed straight back as `0` here --
        // read the port the OS actually bound instead, same as any other
        // real address.
        const actualPort = server.address()?.port ?? port;
        options.onListen({
          path: `http${cert && key ? "s" : ""}://${hostname}:${actualPort}/`,
          port: actualPort,
        });
      }
    });
  }

  return {
    get finished() {
      return _finished;
    },
    async [Symbol.asyncDispose]() {
      server.close();
      await _finished;
    },
  };
};

/**
 * WebSocket middleware composable.
 * Returns a middleware `(innerHandler) => composedHandler` that upgrades
 * WebSocket requests and delegates everything else to the inner handler.
 *
 * If `wsHandler` throws or rejects, its socket is closed with code 1011.
 *
 * @param {(ws: import('ws').WebSocket, request: Request, context?: object) => void | Promise<void>} wsHandler
 * @returns {(innerHandler: Function) => Function}
 *
 * @example
 * const handler = onWebSocket((ws, req) => {
 *   ws.on('message', (msg) => ws.send(`echo: ${msg}`));
 * })(router);
 * serve(handler, { port: 3000 });
 */
export const onWebSocket = (wsHandler) => {
  return (innerHandler) => {
    const composed = async (request, context = {}) => {
      const raw = request.raw || context.raw;
      if (
        raw &&
        request.headers.get("upgrade")?.toLowerCase() === "websocket"
      ) {
        // upgradeRawSocket/WEBSOCKET_UPGRADE_RESPONSE live in
        // lib/websocket.mjs (also exported as `@johnhenry/leserve/websocket`) so a
        // caller that wants to make this decision *inline* inside a single
        // request handler -- rather than via this outer middleware
        // wrapping the whole server -- can use the same primitive
        // (@johnhenry/servable's `upgradeWebSocket()` does exactly this).
        const ws = await upgradeRawSocket(raw);
        // Not awaited: it may run for as long as the connection is open.
        const running = wsHandler(ws, request, context);
        if (typeof running?.then === "function") {
          running.then(undefined, (error) => {
            logError("Error in WebSocket handler:", error);
            ws.close(1011);
          });
        }
        return WEBSOCKET_UPGRADE_RESPONSE;
      }
      return innerHandler(request, context);
    };
    composed.fetch = composed;
    return composed;
  };
};

export default serve;
