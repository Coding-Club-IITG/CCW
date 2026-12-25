import { createServer } from "node:http";

async function start() {
  // Match the production mode previously set by the Next CLI.
  if (!process.env.NODE_ENV)
    Object.assign(process.env, { NODE_ENV: "production" });
  const { default: next } = await import("next");
  const port = Number(process.env.PORT ?? 3000);
  const app = next({ dev: false, port });
  await app.prepare();

  // Next loads the production environment during prepare. The Pulse modules
  // validate it on import, so load them only once the environment is ready.
  const { webEnv } = await import("@/lib/env/web");
  const { createDefaultIdentityResolver, createProductionMembershipResolver } =
    await import("@/lib/pulse/realtime/auth");
  const { attachPulseSocketServer } =
    await import("@/lib/pulse/realtime/socketServer");
  const server = createServer(app.getRequestHandler());
  const pulse = attachPulseSocketServer(server, {
    singleton: true,
    identityResolver: createDefaultIdentityResolver({
      guestSecret: webEnv.AUTH_SECRET,
      baseUrl: webEnv.BASE_URL,
      // Run Better Auth in its Next.js runtime. Only send the session cookie
      // to the local listener, never to a host chosen by the socket client.
      async getSession(headers) {
        const cookie = headers.get("cookie");
        if (!cookie) return null;
        const response = await fetch(
          `http://127.0.0.1:${port}/api/auth/get-session`,
          {
            headers: { cookie },
            redirect: "error",
            signal: AbortSignal.timeout(5_000),
          },
        );
        if (!response.ok) throw new Error("Session lookup failed");
        return response.json();
      },
    }),
    membershipResolver: createProductionMembershipResolver(),
    corsOrigins: [webEnv.BASE_URL, ...webEnv.TRUSTED_ORIGINS].map(
      (url) => new URL(url).origin,
    ),
  });

  const shutdown = async () => {
    await pulse.close();
    await app.close();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  server.listen(port, () => console.log(`CCW listening on port ${port}`));
}

start().catch((error) => {
  console.error("CCW web server failed to start", error);
  process.exitCode = 1;
});
