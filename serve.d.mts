import type { IncomingMessage } from "node:http";
import type { WebSocket } from "ws";

/** The second argument `serve()` passes to a handler. */
export interface ServeContext {
  remoteAddress: string | undefined;
  raw: IncomingMessage;
  /** A fresh Map for each request. */
  state: Map<any, any>;
}

/** What a handler may return: a Response, or the WebSocket upgrade marker. */
export type HandlerResult = Response | { readonly status: 101 };

export type Handler = (
  request: Request,
  context: ServeContext
) => HandlerResult | Promise<HandlerResult>;

export interface ServeOptions {
  /** Default: 8000. */
  port?: number;
  /** Default: "localhost". */
  hostname?: string;
  /** HTTPS is used only when both `cert` and `key` are given. */
  cert?: string | Buffer;
  key?: string | Buffer;
  /** Aborting it closes the server. */
  signal?: AbortSignal;
  onListen?: (info: { path: string; port: number }) => void;
  /** Used when no handler argument is given. */
  handler?: Handler;
}

export interface Server {
  /** Resolves when the server closes; rejects if it fails, e.g. to listen. */
  readonly finished: Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export declare function serve(handler: Handler, options?: ServeOptions): Server;
export declare function serve(options: ServeOptions, handler?: Handler): Server;

export declare function onWebSocket(
  wsHandler: (ws: WebSocket, request: Request, context: ServeContext) => void
): (innerHandler: Handler) => Handler & { fetch: Handler };

export default serve;
