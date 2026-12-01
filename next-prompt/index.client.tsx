import type { PluginButton, PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import { logRpc, suggestRpc } from "./shared/suggest";

const IDLE: Pick<PluginButton, "title" | "label" | "icon" | "disabled"> = {
  title: "다음 프롬프트 추천 (Opus 5.5)",
  label: "추천",
  icon: "Lightbulb",
  disabled: false,
};

type AgentLike = { id: string; workspaceId?: string | null; archivedAt?: string | null };

export default function contribute(client: PluginClientContext) {
  const pills = new Map<string, { workspaceId: string; pill: PluginButtonRegistration }>();
  const busy = new Set<string>();
  const resetTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const lifetime = new AbortController();
  let disposed = false;

  function clearReset(agentId: string) {
    const t = resetTimers.get(agentId);
    if (t) clearTimeout(t);
    resetTimers.delete(agentId);
  }

  function log(message: string) {
    client.rpc(logRpc, { message }).catch(() => {});
  }

  function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      promise.then(
        (v) => (clearTimeout(t), resolve(v)),
        (e) => (clearTimeout(t), reject(e)),
      );
    });
  }

  async function suggest(agentId: string) {
    if (busy.has(agentId)) return;
    busy.add(agentId);
    clearReset(agentId);
    const pill = pills.get(agentId)?.pill;
    pill?.update({ label: "추천 중…", icon: "Loader", disabled: true });
    const started = Date.now();
    log(`press agent=${agentId} pill=${pill ? "yes" : "no"} platform=${Platform.OS}`);
    try {
      const { suggestion } = await withTimeout(
        client.rpc(suggestRpc, { agentId }),
        65_000,
        "suggest rpc",
      );
      log(`rpc ok in ${Date.now() - started}ms, ${suggestion.length} chars`);
      let composers = client.composers({ agentId });
      if (composers.length === 0) composers = client.composers({ focused: true });
      log(`composers=${composers.length} contexts=${composers.map((c) => c.context).join(",")}`);
      if (composers.length === 0) throw new Error("composer not found");
      for (const composer of composers) {
        const current = composer.prompt.trim();
        // Never overwrite what the user already typed: append below it instead.
        if (current) composer.setPrompt(`${composer.prompt.trimEnd()}\n\n${suggestion}`);
        else composer.insertText(suggestion);
        // A composer reference is a snapshot; read again to see what Paseo stored.
        const after = client.composers({ agentId })[0];
        const focused = client.composers({ focused: true })[0];
        log(
          `wrote via ${current ? "setPrompt" : "insertText"}; before=${current.length} after=${after?.prompt.length ?? "none"} focusedComposer=${focused ? `${focused.prompt.length} chars` : "none"}`,
        );
        // focus() can hang when the input cannot take focus; never let it block the pill.
        void withTimeout(composer.focus(), 3_000, "focus").catch((e) => log(String(e)));
      }
      pill?.update(IDLE);
    } catch (err) {
      console.error("[next-prompt] suggestion failed", err);
      log(`failed after ${Date.now() - started}ms: ${err instanceof Error ? err.message : String(err)}`);
      pill?.update({ label: "추천 실패", icon: "TriangleAlert", disabled: false });
      resetTimers.set(
        agentId,
        setTimeout(() => {
          resetTimers.delete(agentId);
          if (!busy.has(agentId)) pills.get(agentId)?.pill.update(IDLE);
        }, 4_000),
      );
    } finally {
      busy.delete(agentId);
    }
  }

  function upsert(agent: AgentLike) {
    if (disposed) return;
    const workspaceId = agent.workspaceId ?? null;
    if (!workspaceId || agent.archivedAt) {
      remove(agent.id);
      return;
    }
    const existing = pills.get(agent.id);
    if (existing?.workspaceId === workspaceId) return;
    existing?.pill.remove();
    const pill = client.addComposerPill({
      id: "next-prompt",
      workspaceId,
      agentId: agent.id,
      button: { ...IDLE, behavior: { kind: "action", onPress: () => suggest(agent.id) } },
    });
    pills.set(agent.id, { workspaceId, pill });
  }

  function remove(agentId: string) {
    clearReset(agentId);
    pills.get(agentId)?.pill.remove();
    pills.delete(agentId);
  }

  let release: (() => Promise<void>) | null = null;
  async function follow(): Promise<void> {
    const directory = await client.paseo.agents.list({
      filter: { includeArchived: false },
      subscribe: {},
      signal: lifetime.signal,
    });
    if (disposed) {
      await directory.subscription.release();
      return;
    }
    release = () => directory.subscription.release();
    for (const { agent } of directory.entries) upsert(agent);
    directory.subscription.subscribe({
      snapshot({ entries }) {
        const seen = new Set<string>();
        for (const { agent } of entries) {
          seen.add(agent.id);
          upsert(agent);
        }
        for (const id of [...pills.keys()]) if (!seen.has(id)) remove(id);
      },
      update(message) {
        if (message.type !== "agent_update") return;
        const update = message.payload;
        if (update.kind === "upsert") upsert(update.agent);
        else if (update.kind === "remove") remove(update.agentId);
      },
    });
  }

  // The host may not be connected yet when the plugin starts; retry with backoff.
  void (async () => {
    for (let attempt = 0; !disposed; attempt++) {
      try {
        await follow();
        return;
      } catch (err) {
        if (disposed) return;
        console.error("[next-prompt] could not follow agents; retrying", err);
        await new Promise((r) => setTimeout(r, Math.min(30_000, 1_000 * 2 ** attempt)));
      }
    }
  })();

  // Fallback entry point: Cmd+K → "다음 프롬프트 추천".
  client.addCommandCenterItem({
    id: "suggest",
    title: "다음 프롬프트 추천 (Opus 5.5)",
    icon: "Lightbulb",
    keywords: ["suggest", "next prompt", "추천"],
    context: "agent",
    onSelect: ({ agent }) => suggest(agent.id),
  });

  return async () => {
    disposed = true;
    lifetime.abort();
    for (const id of [...resetTimers.keys()]) clearReset(id);
    for (const id of [...pills.keys()]) remove(id);
    await release?.();
  };
}
