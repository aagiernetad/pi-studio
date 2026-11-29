
import { DurableHost } from "./durable/host.js";
import { registerDurableProbeHandlers } from "./durable/handlers.js";
import { registerConversationHandlers } from "./durable/conversation-handlers.js";

import { RuntimeHandlerRegistry } from "./handlers/registry.js";
import { RuntimeRequestDispatcher } from "./handlers/dispatcher.js";
import { registerRuntimeHandlers } from "./handlers/runtime.js";
import { registerProviderHandlers } from "./handlers/providers.js";
import { registerProviderCredentialHandlers } from "./handlers/provider-credentials.js";
import { registerProviderTestHandlers } from "./handlers/provider-test.js";
import { createSystemCredentialStore } from "./credentials/system-store.js";
import { registerProviderConfigHandlers } from "./handlers/provider-config.js";
import { registerChatHandlers } from "./durable/chat-handlers.js";
import { registerWorkspaceHandlers } from "./handlers/workspace.js";

import { JsonlServer } from "./server/jsonl-server.js";

/**
 * Pi Studio Node.js Runtime Composition Root。
 * 负责组合依赖、启动和关闭，不实现业务逻辑。
 */
async function main(): Promise<void> {
  const dataDir = process.env.PI_STUDIO_DATA_DIR;

  if (!dataDir) {
    throw new Error("PI_STUDIO_DATA_DIR is required");
  }

  // 可信启动配置可指定独立命名空间，用于隔离桌面集成测试。
  const credentials = createSystemCredentialStore(process.env.PI_STUDIO_CREDENTIAL_SERVICE);
  const durableHost = await DurableHost.open(dataDir, credentials);

  process.stderr.write("[runtime] DurableHost ready\n");

  try {
    const registry = new RuntimeHandlerRegistry();

    registerRuntimeHandlers(registry);
    registerProviderHandlers(registry, durableHost.models);
    registerProviderCredentialHandlers(registry, durableHost.models, credentials);
    registerProviderTestHandlers(registry, durableHost.models);
    registerProviderConfigHandlers(registry, durableHost);

    // 旧版持久化诊断接口，暂时保留
    registerDurableProbeHandlers(registry, durableHost);

    // 正式 Conversation IPC
    registerConversationHandlers(registry, durableHost);
    registerChatHandlers(registry, durableHost);
    registerWorkspaceHandlers(registry, durableHost.workspace);

    const dispatcher = new RuntimeRequestDispatcher(registry);

    const server = new JsonlServer(dispatcher, {
      maxConcurrentRequests: 8,
      requestTimeoutMs: 15_000,
      maxLineBytes: 64 * 1024,
      shutdownGraceMs: 3_000,
    });

    process.once("SIGINT", () => server.stop());
    process.once("SIGTERM", () => server.stop());

    await server.run();
  } finally {
    await durableHost.close();

    process.stderr.write("[runtime] DurableHost closed\n");
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `[runtime] Fatal error: ${String(error)}\n`,
  );

  process.exitCode = 1;
});
