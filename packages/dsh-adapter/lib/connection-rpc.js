/** Keep browser routes in a child fiber so headless DSH still loads claw_run.
 * Connection registers routes on the Context reading its RPC face; that same
 * Context must inject WebServer and owns route disposal.
 */
export function mountConnectionRpcChannels(ctx, channels) {
    const host = ctx;
    if (typeof host.inject !== "function" || channels.length === 0)
        return;
    host.inject(["connection", "webServer"], (child) => {
        try {
            const rpc = child.connection.rpc;
            if (typeof rpc?.handle !== "function")
                return;
            for (const channel of channels) {
                rpc.handle(channel.channel, channel.handler);
            }
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.warn(`[claw-kit] settings RPC channel was not mounted: ${message}`);
        }
    });
}
//# sourceMappingURL=connection-rpc.js.map