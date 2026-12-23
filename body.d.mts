export interface LimitOptions {
  /** Max body size in bytes; rejects with `status: 413` when exceeded. */
  limit?: number;
}

/** Rejects with a SyntaxError carrying `status: 400` on invalid JSON. */
export declare function json<T = any>(request: Request, options?: LimitOptions): Promise<T>;
export declare function text(request: Request, options?: LimitOptions): Promise<string>;
export declare function form(request: Request): Promise<FormData>;
export declare function buffer(request: Request, options?: LimitOptions): Promise<ArrayBuffer>;

export declare function respond(
  data: unknown,
  options?: { status?: number; headers?: Record<string, string> }
): Response;
export declare function redirect(url: string, status?: number): Response;
export declare function error(message: string, status?: number): Response;
