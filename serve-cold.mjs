#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import serve from "./serve.mjs";

const options = {
  port: {
    type: "string",
    short: "p",
    default: "8000",
  },
  export: {
    type: "string",
    short: "e",
    default: "default",
  },
  verbose: {
    type: "boolean",
    short: "V",
    default: false,
  },
  echo: {
    type: "boolean",
    short: "c",
    default: false,
  },
  help: {
    type: "boolean",
    short: "h",
    default: false,
  },
  version: {
    type: "boolean",
    default: false,
  },
};

const usage = `Usage: leserve <path-to-file> [options]
       leserve --echo [options]

  -p, --port <port>    Port to listen on (default: 8000)
  -e, --export <name>  Export to serve (default: "default")
  -c, --echo           Respond with each request as JSON
  -V, --verbose        Log what the server is doing
  -h, --help           Show this help
      --version        Show the version`;

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

let parsed;
try {
  parsed = parseArgs({ options, allowPositionals: true });
} catch (error) {
  fail(`${error.message}\n${usage}`);
}
const { values, positionals } = parsed;

if (values.help) {
  console.log(usage);
  process.exit(0);
}

if (values.version) {
  const manifest = new URL("./package.json", import.meta.url);
  console.log(JSON.parse(readFileSync(manifest, "utf8")).version);
  process.exit(0);
}

if (!values.echo && positionals.length !== 1) {
  fail(usage);
}

const filePath = resolve(positionals[0] || "");
const port = Number(values.port);
if (!/^\d+$/.test(values.port) || port > 65535) {
  fail(`Invalid port: ${values.port}\n${usage}`);
}

const listen = (handler, onListen) => {
  serve({ port, onListen }, handler).finished.catch((error) => {
    fail(`Server error: ${error.message}`);
  });
};

const caseServe = async () => {
  let module;
  try {
    module = await import(pathToFileURL(filePath));
  } catch (error) {
    // Printed whole: a syntax error's location is in the stack.
    console.error(`Could not load ${filePath}`);
    console.error(error);
    process.exit(1);
  }
  const handler = module[values.export];

  if (typeof handler === "function") {
    listen(handler, ({ port }) => {
      if (values.verbose) {
        console.log(`Listening on port ${port}`);
      }
    });
  } else {
    fail(`Export '${values.export}' is not a function in ${filePath}`);
  }
};

if (values.echo) {
  listen(
    async (request) => {
      const reqObject = {
        method: request.method,
        url: request.url,
        headers: Object.fromEntries(request.headers),
        body: await request.text(),
      };

      const requestJSON = JSON.stringify(reqObject, null, " ");
      if (values.verbose) {
        console.log("requestJSON: ", requestJSON);
      }
      return new Response(requestJSON, {
        status: 200,
        headers: new Headers({
          "content-type": "application/json",
        }),
      });
    },
    ({ port }) => {
      if (values.verbose) {
        console.log(`Echoing on port ${port}`);
      }
    }
  );
} else {
  caseServe();
}
