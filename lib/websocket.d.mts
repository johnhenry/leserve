import type { IncomingMessage } from "node:http";
import type { WebSocket } from "ws";

export declare function upgradeRawSocket(raw: IncomingMessage): Promise<WebSocket>;
export declare const WEBSOCKET_UPGRADE_RESPONSE: Readonly<{ status: 101 }>;
