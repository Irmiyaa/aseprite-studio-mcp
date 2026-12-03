#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { HybridBackend } from "./hybrid-backend.js";
import { registerTools } from "./tools.js";

async function main() {
  const server = new McpServer({
    name: "aseprite-studio-mcp",
    version: "0.2.0",
  });

  const backend = new HybridBackend();
  await backend.init();
  registerTools(server, backend);

  const shutdown = async () => {
    await backend.shutdown().catch(() => undefined);
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  const transport = new StdioServerTransport();
  await server.connect(transport);

  const live = backend.bridge.getStatus();
  const wsInfo = live.listening ? `live-bridge=${live.url}` : `live-bridge=off`;
  console.error(`[aseprite-studio-mcp] running on stdio (mode=${backend.mode}, ${wsInfo})`);
}

main().catch((err) => {
  console.error("[aseprite-studio-mcp] fatal:", err);
  process.exit(1);
});
