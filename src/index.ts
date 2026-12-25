import { loadConfig } from "./config.js";
import { createAdapterServer } from "./server.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const adapter = createAdapterServer({ config });
  const running = await adapter.start();

  console.log(
    JSON.stringify({
      event: "adapter_listening",
      host: running.host,
      port: running.port,
      mode: config.twoStageActivation ? "two-stage" : "static",
      workspace: config.workspaceDir,
    }),
  );

  const shutdown = async (signal: string): Promise<void> => {
    console.log(JSON.stringify({ event: "adapter_shutdown", signal }));
    await running.close();
    process.exit(0);
  };

  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
}

main().catch((err: unknown) => {
  console.error("Fatal adapter startup error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
