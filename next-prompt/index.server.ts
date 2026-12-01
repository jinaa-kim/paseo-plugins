import type { PluginServerContext } from "@getpaseo/plugin/server";
import { stopAll, suggestNextPrompt } from "./server/suggest";
import { logRpc, suggestRpc } from "./shared/suggest";

export default function contribute(server: PluginServerContext) {
  server.handle(suggestRpc, suggestNextPrompt);
  server.handle(logRpc, async ({ message }) => {
    console.log(`[next-prompt/client] ${message}`);
    return { ok: true };
  });
  return () => stopAll();
}
