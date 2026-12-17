export type ConnectionRpcHandler = (endpoint: string, payload: unknown, signal: AbortSignal) => Promise<unknown>;
export type ConnectionRpcChannel = {
    channel: string;
    handler: ConnectionRpcHandler;
};
/** Keep browser routes in a child fiber so headless DSH still loads claw_run.
 * Connection registers routes on the Context reading its RPC face; that same
 * Context must inject WebServer and owns route disposal.
 */
export declare function mountConnectionRpcChannels(ctx: unknown, channels: ConnectionRpcChannel[]): void;
