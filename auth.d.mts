type Handler<C> = (request: Request, ctx: C) => any;
type Middleware = <C>(handler: Handler<C>) => (request: Request, ctx: C) => Promise<any>;

export declare function basicAuth(
  validate: (username: string, password: string, request: Request) => boolean | Promise<boolean>
): Middleware;

export declare function bearerAuth(
  validate: (token: string, request: Request) => boolean | Promise<boolean>
): Middleware;

export declare function apiKeyAuth(
  validate: (key: string, request: Request) => boolean | Promise<boolean>,
  options?: { header?: string }
): Middleware;
