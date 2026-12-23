export interface TestClient<R> {
  (path: string, init?: RequestInit): Promise<R>;
  get(path: string, headers?: Record<string, string>): Promise<R>;
  head(path: string, headers?: Record<string, string>): Promise<R>;
  post(path: string, body?: unknown, headers?: Record<string, string>): Promise<R>;
  put(path: string, body?: unknown, headers?: Record<string, string>): Promise<R>;
  patch(path: string, body?: unknown, headers?: Record<string, string>): Promise<R>;
  delete(path: string, headers?: Record<string, string>): Promise<R>;
}

export declare function testHandler<R = Response>(
  handler: (request: Request, context?: any) => R | Promise<R>,
  options?: { base?: string; context?: unknown }
): TestClient<R>;
