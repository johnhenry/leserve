// test-serve.mjs
//
// Exercises the `serve()` handler-based server path and its supporting
// modules: serve.mjs, onWebSocket, body.mjs, auth.mjs, compose.mjs, and
// lib/node-to-web.mjs (the client-response-side counterpart to
// lib/node-request.mjs, which serve() itself already exercises implicitly
// via every request it handles).
//
// `test-harness.mjs`'s `testHandler()` is used for the pure `(Request, ctx)
// => Response` middleware tests (body parsing, auth, compose) since those
// don't need a real socket. It is *not* used for the `serve()` start/stop
// and `onWebSocket()` tests below, because those specifically need to
// exercise the real Node `http`/`ws` server plumbing (listening sockets,
// the `duplex: "half"` request body wiring, and the raw-socket WebSocket
// upgrade) that `testHandler()` deliberately bypasses.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import https from "node:https";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import genPort from "./gen-random-port.mjs";
import serve, { onWebSocket } from "./serve.mjs";
import { upgradeRawSocket, WEBSOCKET_UPGRADE_RESPONSE } from "./lib/websocket.mjs";
import { setTrailers } from "./lib/trailers.mjs";
import { toWebResponse } from "./lib/node-to-web.mjs";
import { json, text, form, buffer, respond } from "./body.mjs";
import { basicAuth, bearerAuth, apiKeyAuth } from "./auth.mjs";
import { compose } from "./compose.mjs";
import { testHandler } from "./test-harness.mjs";

const isPortClosed = (port) => {
  return new Promise((resolve) => {
    const server = http.createServer();
    server.listen(port, () => {
      server.close(() => resolve(true));
    });
    server.on("error", () => {
      resolve(false);
    });
  });
};

/**
 * Send a raw HTTP request over a plain TCP socket and resolve with the
 * status line once the connection closes. Used to exercise request-lines
 * that `fetch()` itself would refuse to construct (e.g. a malformed
 * absolute-form URL), so we can confirm the server degrades to an error
 * response instead of crashing.
 */
const sendRaw = (port, rawRequest) => {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "localhost", () => {
      socket.write(rawRequest);
    });
    let data = "";
    socket.on("data", (chunk) => (data += chunk.toString()));
    socket.on("close", () => {
      clearTimeout(timer);
      resolve(data);
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("timed out waiting for a response"));
    }, 5000);
  });
};

/**
 * Start a `serve()` server and resolve only once it's actually listening.
 * `serve()` itself returns synchronously — `server.listen()` completes
 * asynchronously in the background — so connecting immediately afterward
 * (particularly via a raw socket, which has far less overhead than
 * `fetch()` and can reach the OS before `listen()` has finished) can race
 * a not-yet-listening server and fail with ECONNREFUSED under load.
 */
const serveReady = (handler, options) => {
  let server;
  return new Promise((resolve) => {
    server = serve(handler, {
      ...options,
      onListen: (info) => {
        options?.onListen?.(info);
        resolve(server);
      },
    });
  });
};

describe("serve()", async () => {
  await test("onListen reports the actual OS-assigned port for port: 0, not the literal 0 requested", async () => {
    let reportedPort;
    const server = await serveReady((request) => new Response("ok"), {
      port: 0,
      onListen: (info) => {
        reportedPort = info.port;
      },
    });
    try {
      assert.ok(reportedPort > 0);
      const res = await fetch(`http://localhost:${reportedPort}/`);
      assert.equal(res.status, 200);
    } finally {
      await server[Symbol.asyncDispose]();
    }
  });

  await test("starts and stops a server", async () => {
    const port = await genPort();
    const server = await serveReady((request) => new Response("ok"), { port });
    try {
      await assert.doesNotReject(fetch(`http://localhost:${port}/`));
    } finally {
      await server[Symbol.asyncDispose]();
    }
    const closed = await isPortClosed(port);
    assert.ok(closed, `Port ${port} should be closed after disposing the server`);
  });

  await test("also accepts the (options, handler) call order", async () => {
    const port = await genPort();
    // Can't use serveReady() here -- it always calls serve(handler, options),
    // and the whole point of this test is exercising the *other* order.
    // Waits for onListen itself instead, same race fix, different plumbing.
    const server = await new Promise((resolvePromise) => {
      const s = serve({ port, onListen: () => resolvePromise(s) }, () => new Response("ok"));
    });
    try {
      const res = await fetch(`http://localhost:${port}/`);
      assert.equal(res.status, 200);
    } finally {
      await server[Symbol.asyncDispose]();
    }
  });

  await test("basic handler round-trip: request in, response out", async () => {
    const port = await genPort();
    const server = await serveReady(
      async (request) => {
        const url = new URL(request.url);
        return new Response(
          JSON.stringify({
            method: request.method,
            pathname: url.pathname,
            body: request.method === "POST" ? await request.text() : null,
          }),
          { status: 201, headers: { "content-type": "application/json" } }
        );
      },
      { port }
    );
    try {
      const res = await fetch(`http://localhost:${port}/hello`, {
        method: "POST",
        body: "payload",
      });
      assert.equal(res.status, 201);
      const data = await res.json();
      assert.deepEqual(data, {
        method: "POST",
        pathname: "/hello",
        body: "payload",
      });
    } finally {
      await server[Symbol.asyncDispose]();
    }
  });

  await test("onWebSocket() composes with an inner handler", async () => {
    const port = await genPort();
    const fallback = () => new Response("not a websocket", { status: 200 });
    const handler = onWebSocket((ws) => {
      ws.on("message", (message) => {
        ws.send(`echo: ${message}`);
      });
    })(fallback);

    // serveReady(), not raw serve() -- server.listen() completes
    // asynchronously, so fetching immediately after serve() returns can
    // race a not-yet-listening server (see serveReady()'s own doc comment
    // above); confirmed flaky in practice (3 of 4 runs failed with
    // ECONNREFUSED) before this fix, not just theoretical.
    const server = await serveReady(handler, { port });
    try {
      // Non-upgrade requests still fall through to the inner handler.
      const res = await fetch(`http://localhost:${port}/`);
      assert.equal(await res.text(), "not a websocket");

      await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://localhost:${port}`);
        ws.on("open", () => ws.send("hi"));
        ws.on("message", (data) => {
          try {
            assert.equal(data.toString(), "echo: hi");
            ws.close();
            resolve();
          } catch (err) {
            reject(err);
          }
        });
        ws.on("error", reject);
      });
    } finally {
      await server[Symbol.asyncDispose]();
    }
  });

  await test("upgradeRawSocket()/WEBSOCKET_UPGRADE_RESPONSE work standalone, called inline from a request handler -- the shape @johnhenry/servable's upgradeWebSocket() uses, not just via onWebSocket()'s outer-middleware sugar", async () => {
    const port = await genPort();
    const handler = async (request, context) => {
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const ws = await upgradeRawSocket(request.raw || context.raw);
        ws.on("message", (message) => ws.send(`inline-echo: ${message}`));
        return WEBSOCKET_UPGRADE_RESPONSE;
      }
      return new Response("not a websocket", { status: 200 });
    };

    // serve() itself always calls toWebRequest(req, { attachRaw: true }) --
    // this handler just relies on that already being the case for `serve()`
    // callers, same as onWebSocket() does. serveReady(), not raw serve()
    // -- see the "onWebSocket() composes..." test above for why.
    const server = await serveReady(handler, { port });
    try {
      const res = await fetch(`http://localhost:${port}/`);
      assert.equal(await res.text(), "not a websocket");

      await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://localhost:${port}`);
        ws.on("open", () => ws.send("hi"));
        ws.on("message", (data) => {
          try {
            assert.equal(data.toString(), "inline-echo: hi");
            ws.close();
            resolve();
          } catch (err) {
            reject(err);
          }
        });
        ws.on("error", reject);
      });
    } finally {
      await server[Symbol.asyncDispose]();
    }
  });

  await test("setTrailers()/getTrailers() -- trailers are sent after a streamed body, resolved from a Promise computed from the body itself", async () => {
    const port = await genPort();
    const handler = () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("hello "));
          controller.enqueue(new TextEncoder().encode("world"));
          controller.close();
        },
      });
      const response = new Response(stream, { headers: { "Content-Type": "text/plain" } });
      // A Promise, not a resolved value -- exercises the "computed after
      // the body" case (e.g. a running checksum), not just a static trailer.
      setTrailers(response, Promise.resolve({ "X-Checksum": "deadbeef" }));
      return response;
    };

    const server = await serveReady(handler, { port });
    try {
      const { body, trailers } = await new Promise((resolvePromise, reject) => {
        const req = http.request(`http://localhost:${port}/`, (res) => {
          let data = "";
          res.on("data", (chunk) => (data += chunk));
          res.on("end", () => resolvePromise({ body: data, trailers: res.trailers }));
        });
        req.on("error", reject);
        req.end();
      });
      assert.equal(body, "hello world");
      assert.equal(trailers["x-checksum"], "deadbeef");
    } finally {
      await server[Symbol.asyncDispose]();
    }
  });

  await test("a malformed request-target returns 400 instead of crashing the process", async () => {
    const port = await genPort();
    const server = await serveReady((request) => new Response("ok"), { port });
    try {
      // A well-formed HTTP request line whose absolute-form target contains
      // invalid IPv6-bracket syntax. Node's HTTP parser accepts this and
      // hands it straight through as `req.url`, but the WHATWG `URL`
      // constructor throws on it. Regression for: `toWebRequest()` used to
      // be called *outside* the request handler's try/catch, so this single
      // request crashed the entire process instead of getting an error
      // response.
      const response = await sendRaw(
        port,
        "GET http://[::1:bad/ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
      );
      assert.match(response, /^HTTP\/1\.1 400 /);

      // The process (and this server) must still be alive and serving.
      const res = await fetch(`http://localhost:${port}/`);
      assert.equal(res.status, 200);
    } finally {
      await server[Symbol.asyncDispose]();
    }
  });

  await test("repeated response headers (e.g. multiple Set-Cookie) are all sent, not just the last one", async () => {
    const port = await genPort();
    const server = await serveReady(() => {
      const headers = new Headers();
      headers.append("set-cookie", "a=1");
      headers.append("set-cookie", "b=2");
      return new Response("ok", { headers });
    }, { port });
    try {
      const res = await fetch(`http://localhost:${port}/`);
      // `Headers.getSetCookie()` gives back each Set-Cookie value distinctly.
      assert.deepEqual(res.headers.getSetCookie().sort(), ["a=1", "b=2"]);
    } finally {
      await server[Symbol.asyncDispose]();
    }
  });

  await test("a response body stream that errors mid-response does not crash the process", async () => {
    const port = await genPort();
    const server = await serveReady(() => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("partial-"));
          setTimeout(() => controller.error(new Error("upstream broke")), 20);
        },
      });
      return new Response(stream, { status: 200 });
    }, { port });
    try {
      const res = await fetch(`http://localhost:${port}/`);
      assert.equal(res.status, 200);
      // The connection is terminated once the stream errors; reading the
      // body to completion should reject rather than hang.
      await assert.rejects(res.text());

      // The process (and this server) must still be alive and serving.
      const ok = await fetch(`http://localhost:${port}/`).catch(() => null);
      // The handler always errors on this route, but a *new* request must
      // still be accepted and handled (not have crashed the process).
      assert.ok(ok, "server must still accept new connections");
    } finally {
      await server[Symbol.asyncDispose]();
    }
  });

  await test("a 413 thrown by body.mjs's `limit` option surfaces as a real 413, not a generic 500", async () => {
    const port = await genPort();
    const server = await serveReady(async (request) => {
      await json(request, { limit: 8 });
      return new Response("should not get here");
    }, { port });
    try {
      const res = await fetch(`http://localhost:${port}/`, {
        method: "POST",
        body: JSON.stringify({ a: "x".repeat(100) }),
      });
      assert.equal(res.status, 413);
    } finally {
      await server[Symbol.asyncDispose]();
    }
  });
});

describe("body.mjs", async () => {
  await test("json() parses a JSON body", async () => {
    const request = new Request("http://localhost/", {
      method: "POST",
      body: JSON.stringify({ a: 1 }),
      headers: { "content-type": "application/json" },
    });
    assert.deepEqual(await json(request), { a: 1 });
  });

  await test("text() parses a text body", async () => {
    const request = new Request("http://localhost/", {
      method: "POST",
      body: "hello world",
    });
    assert.equal(await text(request), "hello world");
  });

  await test("form() parses a FormData body", async () => {
    const fd = new FormData();
    fd.set("name", "Ada");
    const request = new Request("http://localhost/", {
      method: "POST",
      body: fd,
    });
    const parsed = await form(request);
    assert.equal(parsed.get("name"), "Ada");
  });

  await test("buffer() parses an ArrayBuffer body", async () => {
    const request = new Request("http://localhost/", {
      method: "POST",
      body: new Uint8Array([1, 2, 3]),
    });
    const buf = await buffer(request);
    assert.deepEqual(new Uint8Array(buf), new Uint8Array([1, 2, 3]));
  });

  await test("json() throws a 413 when the body exceeds `limit`", async () => {
    const request = new Request("http://localhost/", {
      method: "POST",
      body: JSON.stringify({ a: "x".repeat(100) }),
    });
    await assert.rejects(
      json(request, { limit: 8 }),
      (err) => {
        assert.equal(err.status, 413);
        return true;
      }
    );
  });

  await test("text() throws a 413 when the body exceeds `limit`", async () => {
    const request = new Request("http://localhost/", {
      method: "POST",
      body: "x".repeat(100),
    });
    await assert.rejects(
      text(request, { limit: 8 }),
      (err) => {
        assert.equal(err.status, 413);
        return true;
      }
    );
  });

  await test("json() aborts a streamed body as soon as `limit` is exceeded, without buffering the rest", async () => {
    // Regression for: the old implementation called `request.arrayBuffer()`
    // — which fully drains and buffers the entire body — *before* checking
    // its size against `limit`. That defeats the point of a limit for
    // exactly the case it exists to guard against: a large/DoS-sized
    // payload. This asserts the body's reader is read only once (the
    // first, over-limit chunk) and then cancelled, rather than drained to
    // completion.
    let pullCount = 0;
    let cancelled = false;
    const oversizedChunk = new Uint8Array(16); // exceeds the limit below

    const stream = new ReadableStream({
      pull(controller) {
        pullCount++;
        if (pullCount > 1) {
          // Should never be reached if the limit is enforced while
          // streaming instead of after fully buffering.
          controller.error(new Error("must not pull more chunks after the limit is exceeded"));
          return;
        }
        controller.enqueue(oversizedChunk);
      },
      cancel() {
        cancelled = true;
      },
    });

    const request = new Request("http://localhost/", {
      method: "POST",
      body: stream,
      duplex: "half",
    });

    await assert.rejects(json(request, { limit: 8 }), (err) => {
      assert.equal(err.status, 413);
      return true;
    });
    assert.equal(pullCount, 1, "must not read more of the body after exceeding the limit");
    assert.equal(cancelled, true, "the body reader must be cancelled once the limit is exceeded");
  });
});

describe("auth.mjs", async () => {
  const ok = () => new Response("ok", { status: 200 });

  await test("basicAuth rejects unauthenticated requests and passes through authenticated ones", async () => {
    const app = testHandler(
      basicAuth(async (username, password) => username === "admin" && password === "secret")(ok)
    );

    const unauth = await app.get("/");
    assert.equal(unauth.status, 401);

    const good = await app.get("/", {
      authorization: `Basic ${Buffer.from("admin:secret").toString("base64")}`,
    });
    assert.equal(good.status, 200);

    const bad = await app.get("/", {
      authorization: `Basic ${Buffer.from("admin:wrong").toString("base64")}`,
    });
    assert.equal(bad.status, 401);
  });

  await test("basicAuth rejects malformed credentials (bad base64, or no colon) with 401, not a crash", async () => {
    // Regression for: `atob()` on a non-base64 payload throws synchronously.
    // Since `basicAuth`'s wrapper is an `async` function, that became a
    // rejected promise that propagated past this middleware uncaught
    // (surfacing as a generic 500 upstream) instead of the 401 a malformed
    // credential should produce.
    const app = testHandler(basicAuth(async () => true)(ok));

    const badBase64 = await app.get("/", { authorization: "Basic %%%not-base64%%%" });
    assert.equal(badBase64.status, 401);

    // Valid base64, but no ":" separator — not valid "user:pass" per RFC 7617.
    const noColon = await app.get("/", {
      authorization: `Basic ${Buffer.from("nocolonhere").toString("base64")}`,
    });
    assert.equal(noColon.status, 401);
  });

  await test("basicAuth decodes non-ASCII credentials as UTF-8, not Latin-1", async () => {
    // Regression for: the base64 payload was decoded with `atob()` alone,
    // which returns a Latin-1 binary string, not UTF-8 text. RFC 7617
    // defaults Basic Auth credentials to UTF-8, so a username/password
    // containing a multi-byte character (accented letter, emoji, ...) came
    // out mangled instead of round-tripping intact.
    const username = "admin";
    const password = "café🎉";
    let received;
    const app = testHandler(
      basicAuth(async (u, p) => {
        received = [u, p];
        return true;
      })(ok)
    );

    const res = await app.get("/", {
      authorization: `Basic ${Buffer.from(`${username}:${password}`, "utf-8").toString("base64")}`,
    });

    assert.equal(res.status, 200);
    assert.deepEqual(received, [username, password]);
  });

  await test("bearerAuth rejects unauthenticated requests and passes through authenticated ones", async () => {
    const app = testHandler(bearerAuth(async (token) => token === "secret-token")(ok));

    const unauth = await app.get("/");
    assert.equal(unauth.status, 401);

    const good = await app.get("/", { authorization: "Bearer secret-token" });
    assert.equal(good.status, 200);

    const bad = await app.get("/", { authorization: "Bearer wrong-token" });
    assert.equal(bad.status, 401);
  });

  await test("apiKeyAuth rejects unauthenticated requests and passes through authenticated ones", async () => {
    const app = testHandler(apiKeyAuth(async (key) => key === "the-key")(ok));

    const unauth = await app.get("/");
    assert.equal(unauth.status, 401);

    const good = await app.get("/", { "x-api-key": "the-key" });
    assert.equal(good.status, 200);

    const bad = await app.get("/", { "x-api-key": "wrong-key" });
    assert.equal(bad.status, 401);
  });
});

describe("compose()", async () => {
  await test("chains multiple middleware in order around the base handler", async () => {
    const calls = [];

    const mwA = (next) => async (request, ctx) => {
      calls.push("a-before");
      const res = await next(request, ctx);
      calls.push("a-after");
      return res;
    };

    const mwB = (next) => async (request, ctx) => {
      calls.push("b-before");
      const res = await next(request, ctx);
      calls.push("b-after");
      return res;
    };

    const base = async (request, ctx) => {
      calls.push("base");
      return new Response("done");
    };

    const app = testHandler(compose(mwA, mwB, base));
    const res = await app.get("/");

    assert.equal(await res.text(), "done");
    assert.deepEqual(calls, ["a-before", "b-before", "base", "b-after", "a-after"]);
  });

  await test("with a single function returns it unchanged", () => {
    const handler = () => new Response("solo");
    assert.equal(compose(handler), handler);
  });
});

describe("node-to-web.mjs", async () => {
  await test("toWebResponse() converts status, statusText, headers, and body", async () => {
    const nodeRes = {
      statusCode: 201,
      statusMessage: "Created",
      headers: {
        "content-type": "text/plain",
        "x-multi": ["a", "b"],
        "x-null": null,
      },
    };

    const response = toWebResponse(nodeRes, "hello");

    assert.equal(response.status, 201);
    assert.equal(response.statusText, "Created");
    assert.equal(response.headers.get("content-type"), "text/plain");
    assert.equal(response.headers.get("x-multi"), "a, b");
    assert.equal(response.headers.has("x-null"), false);
    assert.equal(await response.text(), "hello");
  });

  await test("toWebResponse() with no body produces an empty-bodied Response", async () => {
    const nodeRes = { statusCode: 204, statusMessage: "No Content", headers: {} };
    const response = toWebResponse(nodeRes);
    assert.equal(response.status, 204);
    assert.equal(await response.text(), "");
  });

  await test("round-trips a real Node client response (http.request) into a Web Response", async () => {
    const port = await genPort();
    const server = await serveReady(
      () =>
        new Response("real server body", {
          status: 200,
          headers: { "content-type": "text/plain", "x-custom": "yes" },
        }),
      { port },
    );
    try {
      const nodeRes = await new Promise((resolveReq, rejectReq) => {
        const clientReq = http.request(`http://localhost:${port}/`, resolveReq);
        clientReq.on("error", rejectReq);
        clientReq.end();
      });
      const chunks = [];
      for await (const chunk of nodeRes) {
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);

      const response = toWebResponse(nodeRes, body);

      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "text/plain");
      assert.equal(response.headers.get("x-custom"), "yes");
      assert.equal(await response.text(), "real server body");
    } finally {
      await server[Symbol.asyncDispose]();
    }
  });
});

/** Resolve with `promise`, or reject after `ms` so a hang fails the test. */
const within = (promise, ms = 10000) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("timed out")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};

describe("serve() over @johnhenry/webwire", async () => {
  await test("a custom statusText is sent as the reason phrase", async () => {
    const port = await genPort();
    const server = await serveReady(
      () => new Response("x", { status: 201, statusText: "Made It" }),
      { port }
    );
    try {
      const res = await fetch(`http://localhost:${port}/`);
      assert.equal(res.statusText, "Made It");
      await res.text();
    } finally {
      await server[Symbol.asyncDispose]();
    }
  });

  await test("request.url uses https: on an HTTPS server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "leserve-tls-"));
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=localhost",
      "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
    ], { stdio: "ignore" });
    const key = readFileSync(join(dir, "key.pem"));
    const cert = readFileSync(join(dir, "cert.pem"));
    rmSync(dir, { recursive: true, force: true });
    const port = await genPort();
    const server = await serveReady((request) => new Response(request.url), { port, key, cert });
    try {
      const url = await new Promise((resolve, reject) => {
        https.get(
          `https://localhost:${port}/`,
          { rejectUnauthorized: false, agent: false },
          (res) => {
            let data = "";
            res.on("data", (chunk) => (data += chunk));
            res.on("end", () => resolve(data));
          }
        ).on("error", reject);
      });
      assert.equal(url, `https://localhost:${port}/`);
    } finally {
      await server[Symbol.asyncDispose]();
    }
  });

  await test("HEAD to an endless streaming body answers and cancels the body", async () => {
    let cancelled;
    const bodyCancelled = new Promise((resolve) => (cancelled = resolve));
    const port = await genPort();
    let timer;
    const server = await serveReady(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              timer = setInterval(() => controller.enqueue(new Uint8Array([1])), 10);
            },
            cancel() {
              clearInterval(timer);
              cancelled();
            },
          })
        ),
      { port }
    );
    const controller = new AbortController();
    try {
      const res = await within(
        fetch(`http://localhost:${port}/`, { method: "HEAD", signal: controller.signal })
      );
      assert.equal(res.status, 200);
      await within(bodyCancelled);
    } finally {
      controller.abort();
      clearInterval(timer);
      await server[Symbol.asyncDispose]();
    }
  });

  await test("request.signal aborts when the client disconnects", async () => {
    let started;
    const handlerStarted = new Promise((resolve) => (started = resolve));
    let aborted;
    const signalAborted = new Promise((resolve) => (aborted = resolve));
    let release;
    const port = await genPort();
    const server = await serveReady(
      (request) =>
        new Promise((resolve) => {
          release = () => resolve(new Response("late"));
          request.signal.addEventListener("abort", () => {
            aborted();
            release();
          });
          started();
        }),
      { port }
    );
    const controller = new AbortController();
    try {
      const pending = fetch(`http://localhost:${port}/`, { signal: controller.signal });
      pending.catch(() => {});
      await handlerStarted;
      controller.abort();
      await within(signalAborted);
    } finally {
      release?.();
      await server[Symbol.asyncDispose]();
    }
  });
});

describe("serve() lifecycle", async () => {
  await test("an already-aborted signal means the server never listens", async () => {
    const port = await genPort();
    let listened = false;
    const server = serve(() => new Response("ok"), {
      port,
      signal: AbortSignal.abort(),
      onListen: () => (listened = true),
    });
    try {
      await within(server.finished);
      assert.equal(listened, false);
      assert.ok(await isPortClosed(port));
    } finally {
      await server[Symbol.asyncDispose]();
    }
  });

  await test("a listen error a caller handles on the server is not also an unhandled rejection", async () => {
    // @johnhenry/servable's `onError` works this way: it finds the server
    // `serve()` created and listens for its "error" event.
    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen(0, "localhost", resolve));
    const unhandled = [];
    const onUnhandled = (error) => unhandled.push(error);
    process.on("unhandledRejection", onUnhandled);
    const { createServer } = http;
    let created;
    http.createServer = (...args) => (created = createServer(...args));
    try {
      const server = serve(() => new Response("ok"), { port: blocker.address().port });
      const error = await within(new Promise((resolve) => created.on("error", resolve)));
      assert.equal(error.code, "EADDRINUSE");
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(unhandled, []);
      // Still there for a caller that does look at it.
      await assert.rejects(within(server.finished), { code: "EADDRINUSE" });
    } finally {
      http.createServer = createServer;
      process.off("unhandledRejection", onUnhandled);
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  await test("a listen error rejects `finished`", async () => {
    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen(0, "localhost", resolve));
    try {
      const server = serve(() => new Response("ok"), { port: blocker.address().port });
      await assert.rejects(within(server.finished), { code: "EADDRINUSE" });
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });
});

describe("body limits and bad input", async () => {
  const post = (body) => new Request("http://localhost/", { method: "POST", body });

  await test("buffer() honours `limit`", async () => {
    await assert.rejects(buffer(post("x".repeat(100)), { limit: 10 }), { status: 413 });
    assert.equal((await buffer(post("x".repeat(10)), { limit: 10 })).byteLength, 10);
  });

  await test("`limit: 0` rejects any non-empty body", async () => {
    await assert.rejects(text(post("x"), { limit: 0 }), { status: 413 });
    await assert.rejects(json(post("1"), { limit: 0 }), { status: 413 });
    await assert.rejects(buffer(post("x"), { limit: 0 }), { status: 413 });
    assert.equal(await text(post(""), { limit: 0 }), "");
  });

  // Older Firefox (159) has no `Request.prototype.body`, so `request.body` is undefined
  // there even when the request carries a body.
  const postWithoutStream = (body) =>
    Object.defineProperty(post(body), "body", { value: undefined });

  await test("`limit` still reads a request that exposes no body stream", async () => {
    assert.deepEqual(await json(postWithoutStream('{"a":1}'), { limit: 100 }), { a: 1 });
    assert.equal(await text(postWithoutStream("hello"), { limit: 100 }), "hello");
    assert.equal((await buffer(postWithoutStream("hello"), { limit: 5 })).byteLength, 5);
    assert.equal(await text(postWithoutStream(""), { limit: 0 }), "");
    // A request with no body at all is still an empty body.
    assert.equal(await text(new Request("http://localhost/"), { limit: 10 }), "");
  });

  await test("`limit` still answers 413 for a request that exposes no body stream", async () => {
    await assert.rejects(json(postWithoutStream('{"a":1}'), { limit: 3 }), { status: 413 });
    await assert.rejects(text(postWithoutStream("x"), { limit: 0 }), { status: 413 });
    await assert.rejects(buffer(postWithoutStream("x".repeat(100)), { limit: 10 }), { status: 413 });
  });

  await test("a declared Content-Length over `limit` is refused before a stream-less body is read", async () => {
    const request = new Request("http://localhost/", {
      method: "POST",
      body: "x".repeat(100),
      headers: { "content-length": "100" },
    });
    Object.defineProperty(request, "body", { value: undefined });
    await assert.rejects(text(request, { limit: 10 }), { status: 413 });
    assert.equal(request.bodyUsed, false, "the body must not be buffered");
  });

  await test("json() tags a syntax error with status 400, with and without `limit`", async () => {
    await assert.rejects(json(post("{nope")), { name: "SyntaxError", status: 400 });
    await assert.rejects(json(post("{nope"), { limit: 100 }), { name: "SyntaxError", status: 400 });
  });

  await test("invalid JSON reaches the client as a plain-text 400", async () => {
    const port = await genPort();
    const server = await serveReady(async (request) => respond(await json(request)), { port });
    try {
      const res = await fetch(`http://localhost:${port}/`, { method: "POST", body: "{nope" });
      assert.equal(res.status, 400);
      assert.match(res.headers.get("content-type"), /^text\/plain/);
      await res.text();
    } finally {
      await server[Symbol.asyncDispose]();
    }
  });
});

describe("auth scheme and test harness bodies", async () => {
  const ok = () => new Response("ok");

  await test("Basic and Bearer scheme names match case-insensitively", async () => {
    const basic = testHandler(basicAuth(async () => true)(ok));
    const res = await basic.get("/", {
      authorization: `basic ${Buffer.from("a:b").toString("base64")}`,
    });
    assert.equal(res.status, 200);
    let received;
    const bearer = testHandler(bearerAuth(async (token) => (received = token))(ok));
    assert.equal((await bearer.get("/", { authorization: "BEARER Tok" })).status, 200);
    assert.equal(received, "Tok");
  });

  await test("testHandler sends URLSearchParams, Blob and stream bodies unchanged", async () => {
    const app = testHandler(async (request) =>
      respond({ type: request.headers.get("content-type"), body: await request.text() })
    );
    const params = await (await app.post("/", new URLSearchParams({ a: "1" }))).json();
    assert.equal(params.body, "a=1");
    assert.match(params.type, /^application\/x-www-form-urlencoded/);
    const blob = await (await app.put("/", new Blob(["hi"], { type: "text/csv" }))).json();
    assert.deepEqual(blob, { type: "text/csv", body: "hi" });
    const stream = await (await app.patch("/", new Blob(["s"]).stream())).json();
    assert.equal(stream.body, "s");
  });
});

describe("CLI", async () => {
  const cli = fileURLToPath(new URL("./serve-cold.mjs", import.meta.url));
  const run = (...args) =>
    new Promise((resolve) => {
      execFile(process.execPath, [cli, ...args], { timeout: 30000 }, (err, stdout, stderr) =>
        resolve({ code: err ? err.code : 0, stdout, stderr })
      );
    });
  const dir = mkdtempSync(join(tmpdir(), "leserve-cli-"));
  const good = join(dir, "good.mjs");
  writeFileSync(good, 'export default () => new Response("from an absolute path");\n');
  writeFileSync(join(dir, "bad.mjs"), "export default (\n");

  await test("serves a handler given by absolute path", async () => {
    const port = await genPort();
    const child = spawn(process.execPath, [cli, good, "-V", "-p", String(port)]);
    try {
      await within(
        new Promise((resolve, reject) => {
          child.stdout.once("data", resolve);
          child.once("exit", (code) => reject(new Error(`exited ${code}`)));
        })
      );
      const res = await fetch(`http://localhost:${port}/`);
      assert.equal(await res.text(), "from an absolute path");
    } finally {
      child.kill();
    }
  });

  await test("reports load failures and missing exports without -V", async () => {
    const missing = await run(join(dir, "nope.mjs"));
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /nope\.mjs/);
    const syntax = await run(join(dir, "bad.mjs"));
    assert.equal(syntax.code, 1);
    assert.match(syntax.stderr, /SyntaxError|Unexpected/);
    const noExport = await run(good, "-e", "other");
    assert.equal(noExport.code, 1);
    assert.match(noExport.stderr, /'other' is not a function/);
  });

  await test("--help, --version and bad arguments print messages, not stack traces", async () => {
    const help = await run("--help");
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Usage: leserve/);
    const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url)));
    assert.equal((await run("--version")).stdout.trim(), version);
    for (const args of [[good, "-p", "abc"], [good, "-p", "70000"], [good, "--nope"]]) {
      const result = await run(...args);
      assert.equal(result.code, 1, args.join(" "));
      assert.match(result.stderr, /Usage: leserve/);
      assert.doesNotMatch(result.stderr, /\n\s+at /);
    }
  });

  await test("a busy port is reported in one line", async () => {
    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen(0, "localhost", resolve));
    try {
      const result = await run(good, "-p", String(blocker.address().port));
      assert.equal(result.code, 1);
      assert.match(result.stderr, /EADDRINUSE/);
      assert.doesNotMatch(result.stderr, /\n\s+at /);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("package contents", async () => {
  const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url)));

  await test("every export ships a type declaration next to it", () => {
    for (const target of Object.values(pkg.exports)) {
      const declaration = target.replace(/\.mjs$/, ".d.mts");
      assert.ok(existsSync(new URL(declaration, import.meta.url)), declaration);
      const relative = declaration.slice(2);
      assert.ok(
        pkg.files.includes(relative) || pkg.files.includes(`${relative.split("/")[0]}/`),
        `${relative} is not in "files"`
      );
    }
  });

  await test("theres-waldo is not a runtime dependency", () => {
    assert.equal(pkg.dependencies["theres-waldo"], undefined);
  });
});
