// test-survives.mjs
//
// What one client or one failing handler does must stay with its own
// connection. Each case runs a server in a child process without an
// "uncaughtException" handler: the process must still be there afterwards,
// answer HTTP, and keep the WebSocket of another client open.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import serve, { onWebSocket } from "./serve.mjs";
import { upgradeRawSocket, WEBSOCKET_UPGRADE_RESPONSE } from "./lib/websocket.mjs";

const isUpgrade = (request) => request.headers.get("upgrade")?.toLowerCase() === "websocket";
const echo = (ws) => {
  ws.on("message", (message) => ws.send(`echo: ${message}`));
};
const fail = () => {
  throw new Error("from the application");
};
const inline = (after) => async (request) => {
  if (!isUpgrade(request)) return new Response("hi");
  const ws = await upgradeRawSocket(request.raw);
  echo(ws);
  return after(request, ws);
};

const refuse = () => {
  throw new Error("cannot be read");
};
/** Things an application can throw, and the answer to each. */
const oddAnswers = {
  array: [422, "a,b"],
  number: [422, "7"],
  object: [422, "[object Object]"],
  symbol: [422, "Symbol(s)"],
  empty: [422, "Error"],
  noString: [500, "Internal Server Error"],
  message: [500, "Internal Server Error"],
  status: [500, "Internal Server Error"],
  unreadable: [500, "Internal Server Error"],
  revoked: [500, "Internal Server Error"],
};
const odd = {
  array: () => ({ status: 422, message: ["a", "b"] }),
  number: () => ({ status: 422, message: 7 }),
  object: () => ({ status: 422, message: { field: "x" } }),
  symbol: () => ({ status: 422, message: Symbol("s") }),
  empty: () => ({ status: 422 }),
  noString: () => ({ status: 422, message: Object.create(null) }),
  message: () => ({ status: 422, get message() { return refuse(); } }),
  status: () => ({ get status() { return refuse(); } }),
  unreadable: () => ({ get status() { return refuse(); }, [Symbol.for("nodejs.util.inspect.custom")]: refuse }),
  revoked: () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  },
};

/** The servers under test. `/other` always has a plain echo socket. */
const apps = {
  echo: onWebSocket(echo),
  listens: onWebSocket((ws) => {
    ws.on("error", (error) => process.send({ heard: error.message }));
  }),
  flood: onWebSocket((ws) => {
    const timer = setInterval(() => ws.send("x".repeat(100_000)), 1);
    ws.on("close", () => clearInterval(timer));
  }),
  throws: onWebSocket(fail),
  rejects: onWebSocket(async () => fail()),
  rejectsLater: onWebSocket(async () => {
    await sleep(50);
    fail();
  }),
  inline: () => inline(() => WEBSOCKET_UPGRADE_RESPONSE),
  inlineThrows: () => inline(fail),
  inlineResponse: () => inline(() => new Response("not the marker")),
  inlineNothing: () => inline(() => {}),
  inlineTwice: () => inline((request) => upgradeRawSocket(request.raw).then(() => WEBSOCKET_UPGRADE_RESPONSE)),
  inlineLate: () => async (request) => {
    await sleep(200);
    return inline(() => WEBSOCKET_UPGRADE_RESPONSE)(request);
  },
  text: () => async (request) => new Response(await request.text()),
  unread: () => () => new Response("hi"),
  endless: () => () => new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(65536)) })),
  used: () => async () => {
    const response = new Response("used");
    await response.text();
    return response;
  },
  networkError: () => () => Response.error(),
  noResponse: () => () => {},
  throwsNull: () => () => {
    throw null;
  },
  // `?arr` and so on: what the handler throws, by name.
  throwsOdd: () => (request) => {
    throw odd[new URL(request.url).search.slice(1)]();
  },
  trailer: () => () => new Response(null, { headers: { trailer: "x-sum" } }),
  rejectsOdd: onWebSocket(async () => {
    throw odd.unreadable();
  }),
  inlineOdd: () => inline(() => {
    throw odd.unreadable();
  }),
  badReason: () => () => ({ status: 200, statusText: "a\nb", headers: [], body: "x" }),
  badHeader: () => () => ({ status: 200, headers: [["content-length", "2"], ["bad\nname", "x"]], body: "xx" }),
};

if (process.argv[2] === "server") {
  const app = apps[process.argv[3]](() => new Response("hi"));
  const other = onWebSocket(echo)(() => new Response("alive"));
  serve(
    (request, context) => (new URL(request.url).pathname === "/other" ? other : app)(request, context),
    { port: 0, onListen: ({ port }) => process.send({ port }) }
  );
} else {
  const get = (port, path) =>
    new Promise((resolve, reject) => {
      http
        .get({ host: "localhost", port, path, agent: false }, async (res) => {
          let body = "";
          for await (const chunk of res) body += chunk;
          resolve({ status: res.statusCode, headers: res.headers, body });
        })
        .on("error", reject);
    });

  const connect = async (port, path) => {
    const ws = new WebSocket(`ws://localhost:${port}${path}`);
    await once(ws, "open");
    return ws;
  };

  const raw = async (port) => {
    const socket = net.connect(port, "localhost");
    socket.on("error", () => {});
    socket.received = "";
    socket.on("data", (data) => (socket.received += data.toString("latin1")));
    await once(socket, "connect");
    return socket;
  };

  const handshake = (path = "/", { host = "localhost", key = "dGhlIHNhbXBsZSBub25jZQ==" } = {}) =>
    [
      `GET ${path} HTTP/1.1`,
      `Host: ${host}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`,
      "Sec-WebSocket-Version: 13",
      "\r\n",
    ].join("\r\n");

  const until = async (condition, what) => {
    for (let i = 0; i < 1000; i++) {
      if (condition()) return;
      await sleep(20);
    }
    assert.fail(`waited in vain for ${what}`);
  };

  /** Runs `attack` against the server `name`, and checks that nobody else notices. */
  const survives = (title, name, attack) =>
    test(title, async () => {
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const child = fork(fileURLToPath(import.meta.url), ["server", name], {
        env,
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      let stderr = "";
      const heard = [];
      let port;
      let exit;
      child.stderr.on("data", (data) => (stderr += data));
      child.on("exit", (code, signal) => (exit = code ?? signal));
      child.on("message", (message) => {
        if (message.port) port = message.port;
        else heard.push(message.heard);
      });
      try {
        await until(() => port || exit !== undefined, "the server");
        const bystander = await connect(port, "/other");
        bystander.on("error", () => {});
        await attack(port, { stderr: () => stderr, heard });
        await sleep(300);
        assert.equal(exit, undefined, `the server ended:\n${stderr}`);
        bystander.send("still here");
        const [answer] = await once(bystander, "message", { signal: AbortSignal.timeout(20_000) });
        assert.equal(String(answer), "echo: still here");
        assert.equal((await get(port, "/other")).body, "alive");
        assert.equal(exit, undefined, `the server ended:\n${stderr}`);
        bystander.terminate();
      } finally {
        child.kill("SIGKILL");
      }
    });

  /** Opens a socket, writes `bytes` as they are, and expects to be closed with `code`. */
  const violates = (bytes, code) => async (port) => {
    const socket = await raw(port);
    socket.write(handshake());
    await until(() => socket.received.includes("\r\n\r\n"), "the handshake");
    assert.match(socket.received, /^HTTP\/1\.1 101 /);
    socket.received = "";
    socket.write(Buffer.from(bytes));
    await until(() => socket.received.length >= 4, "a close frame");
    const frame = Buffer.from(socket.received, "latin1");
    assert.equal(frame[0], 0x88);
    assert.equal(frame.readUInt16BE(2), code);
    socket.destroy();
  };

  for (const app of ["echo", "inline"]) {
    survives(`${app}: an invalid frame`, app, violates([0xff, 0xff, 0xff, 0xff], 1002));
    survives(`${app}: a message over the size limit`, app, violates([0x82, 0xff, 0, 0, 0, 0, 0x7f, 0, 0, 0, 1, 2, 3, 4], 1009));
    survives(`${app}: text that is not UTF-8`, app, violates([0x81, 0x82, 0, 0, 0, 0, 0xc3, 0x28], 1007));

    survives(`${app}: a client that breaks off`, app, async (port) => {
      for (const send of ["", handshake().slice(0, 40), handshake(), `${handshake()}\x81`]) {
        const socket = await raw(port);
        socket.write(send);
        socket.resetAndDestroy();
        const later = await raw(port);
        later.write(send);
        await sleep(100);
        later.resetAndDestroy();
        const ends = await raw(port);
        ends.end(send);
        await sleep(50);
        ends.destroy();
      }
    });
  }

  survives("the application hears of the error if it listens", "listens", async (port, { heard }) => {
    await violates([0xff, 0xff, 0xff, 0xff], 1002)(port);
    await until(() => heard.length, "the error");
    assert.match(heard[0], /Invalid WebSocket frame/);
  });

  survives("a client that goes away while it is sent to", "flood", async (port) => {
    const ws = await connect(port, "/");
    await once(ws, "message");
    ws._socket.resetAndDestroy();
  });

  survives("an upgrade with an invalid URL or Host", "echo", async (port) => {
    for (const request of [handshake("//"), handshake("/", { host: "a b" })]) {
      const socket = await raw(port);
      socket.write(request);
      await until(() => socket.received, "an answer");
      assert.match(socket.received, /^HTTP\/1\.1 400 /);
      socket.destroy();
      const gone = await raw(port);
      gone.write(request);
      gone.resetAndDestroy();
    }
  });

  survives("a refused handshake, also when its client is gone", "echo", async (port, { stderr }) => {
    const socket = await raw(port);
    socket.write(handshake("/", { key: "short" }));
    await until(() => socket.closed, "the end of the connection");
    assert.match(socket.received, /^HTTP\/1\.1 400 /);
    assert.equal(socket.received.match(/HTTP\/1\.1/g).length, 1);
    for (let i = 0; i < 20; i++) {
      const gone = await raw(port);
      gone.write(handshake("/", { key: "short" }));
      gone.resetAndDestroy();
    }
    assert.equal(stderr(), "");
  });

  survives("a client that is gone before the handler upgrades", "inlineLate", async (port) => {
    for (const leave of ["resetAndDestroy", "destroy", "end"]) {
      const socket = await raw(port);
      socket.write(handshake());
      await sleep(50);
      socket[leave]();
    }
    await sleep(300);
  });

  for (const app of ["throws", "rejects", "rejectsLater", "inlineThrows", "inlineResponse", "inlineNothing", "inlineTwice", "rejectsOdd", "inlineOdd"]) {
    survives(`${app}: the socket is closed with 1011, and it is logged`, app, async (port, { stderr }) => {
      const ws = await connect(port, "/");
      const errors = [];
      ws.on("error", (error) => errors.push(error));
      const [code] = await once(ws, "close", { signal: AbortSignal.timeout(20_000) });
      assert.deepEqual(errors, []);
      assert.equal(code, 1011);
      await until(() => /Error (handling request|in WebSocket handler):/.test(stderr()), "the log");
    });
  }

  for (const app of ["text", "unread"]) {
    survives(`${app}: an upload that breaks off`, app, async (port) => {
      for (const head of ["Content-Length: 1000\r\n\r\nabc", "Transfer-Encoding: chunked\r\n\r\n5\r\nabcde\r\n", "Transfer-Encoding: chunked\r\n\r\nzz\r\n"]) {
        for (const leave of ["resetAndDestroy", "end"]) {
          const socket = await raw(port);
          socket.write(`POST / HTTP/1.1\r\nHost: localhost\r\n${head}`);
          await sleep(50);
          socket[leave]();
        }
      }
    });
  }

  survives("a download that breaks off", "endless", async (port) => {
    for (const leave of ["resetAndDestroy", "destroy"]) {
      const socket = await raw(port);
      socket.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n");
      await until(() => socket.received, "data");
      socket[leave]();
    }
  });

  for (const app of ["used", "networkError", "noResponse", "throwsNull", "badReason", "badHeader"]) {
    survives(`${app}: a response that cannot be sent is a 500`, app, async (port) => {
      const { status, body } = await get(port, "/");
      assert.equal(status, 500);
      assert.equal(body, "Internal Server Error");
    });
  }

  survives("whatever a handler throws gets an answer", "throwsOdd", async (port) => {
    for (const [name, [status, body]] of Object.entries(oddAnswers)) {
      const answer = await get(port, `/?${name}`);
      assert.deepEqual([name, answer.status, answer.body], [name, status, body]);
    }
  });

  survives("a `trailer` header on a response that has no trailers", "trailer", async (port) => {
    for (const request of ["HEAD / HTTP/1.1\r\nHost: localhost", "GET / HTTP/1.0"]) {
      const socket = await raw(port);
      socket.write(`${request}\r\nConnection: close\r\n\r\n`);
      await until(() => socket.received, "an answer");
      assert.match(socket.received, /^HTTP\/1\.1 200 /);
      assert.doesNotMatch(socket.received, /^trailer:/im);
      socket.destroy();
    }
  });
}
