export type ConnectionRpcHandler = (
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
) => Promise<unknown>;

export type ConnectionRpcChannel = {
  channel: string;
  handler: ConnectionRpcHandler;
};

type RpcHost = {
  handle?: (channel: string, handler: ConnectionRpcHandler) => unknown;
};

type ConnectionService = {
  rpc?: RpcHost;
};

type ConnectionChild = {
  connection: ConnectionService;
};

type ConnectionMountContext = {
  inject?: (services: string[], callback: (child: ConnectionChild) => void) => void;
};

/** Keep browser routes in a child fiber so headless DSH still loads claw_run.
 * Connection registers routes on the Context reading its RPC face; that same
 * Context must inject WebServer and owns route disposal.
 */
export function mountConnectionRpcChannels(ctx: unknown, channels: ConnectionRpcChannel[]): void {
  const host = ctx as ConnectionMountContext;
  if (typeof host.inject !== "function" || channels.length === 0) return;
  host.inject(["connection", "webServer"], (child) => {
    try {
      const rpc = child.connection.rpc;
      if (typeof rpc?.handle !== "function") return;
      for (const channel of channels) {
        rpc.handle(channel.channel, channel.handler);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[claw-kit] settings RPC channel was not mounted: ${message}`);
    }
  });
}
