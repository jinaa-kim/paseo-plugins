import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const suggestRpc = defineRpc({
  name: "next-prompt.suggest",
  input: z.object({ agentId: z.string() }),
  output: z.object({ suggestion: z.string() }),
});

/** Client-side diagnostics, written to the plugin logs (`paseo plugin logs next-prompt`). */
export const logRpc = defineRpc({
  name: "next-prompt.log",
  input: z.object({ message: z.string() }),
  output: z.object({ ok: z.boolean() }),
});
