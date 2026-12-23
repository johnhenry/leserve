/**
 * The last argument is the base handler; each one before it is middleware of
 * the shape `(next) => handler`.
 */
export declare function compose<H extends (...args: any[]) => any>(handler: H): H;
export declare function compose(...fns: Array<(...args: any[]) => any>): (request: Request, ctx?: any) => any;
