import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { RpcInput } from "@getpaseo/plugin";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { suggestRpc } from "../shared/suggest";

const MODEL = "claude-opus-5-5";
const EFFORT = "medium";
const RECENT_TURNS = 3;
const TAIL_ITEMS = 60;
// Client RPCs time out at 60s, so finish (or give up) before that.
const TIMEOUT_MS = 55_000;
const MAX_TRANSCRIPT_CHARS = 40_000;

const SYSTEM_PROMPT = `너는 사용자가 코딩 에이전트에게 "다음에 보낼 프롬프트"를 대신 써 주는 역할이다.

주어진 작업 목표와 최근 대화를 읽고, 사용자가 지금 보내면 작업을 가장 잘 앞으로 진척시킬 프롬프트를 딱 하나 써라.

좋은 프롬프트의 기준:
- 뻔한 "계속해", "좋아" 대신, 숙련된 엔지니어/연구자가 던질 법한 날카로운 요청이나 질문이다.
- 에이전트가 놓쳤을 수 있는 검증, 엣지 케이스, 위험, 가정, 다음 논리적 단계를 짚는다.
- 대화에 나온 구체적인 파일명, 함수명, 수치, 결정 사항을 사용한다.
- 에이전트가 사용자에게 질문했거나 선택지를 줬다면, 합리적인 답을 담은 프롬프트로 쓴다.
- 이미 끝난 일을 다시 시키지 않는다.

출력 형식:
- 1~2문장.
- 대화에서 사용자가 쓴 언어와 말투를 따른다 (보통 한국어).
- 프롬프트 본문만 출력한다. 따옴표, 머리말, 설명, 마크다운을 붙이지 않는다.`;

type TimelineEntry = { item: unknown; turnId?: string };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function clip(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const head = Math.floor(max * 0.4);
  return `${t.slice(0, head)}\n…(중략)…\n${t.slice(t.length - (max - head))}`;
}

/** Turns timeline entries into a compact transcript: messages kept, tool calls reduced to names. */
function renderEntries(entries: TimelineEntry[]): string {
  const lines: string[] = [];
  let pendingTools: string[] = [];
  let lastKind: string | null = null;

  const flushTools = () => {
    if (pendingTools.length === 0) return;
    const counts = new Map<string, number>();
    for (const n of pendingTools) counts.set(n, (counts.get(n) ?? 0) + 1);
    const summary = [...counts]
      .map(([n, c]) => (c > 1 ? `${n}×${c}` : n))
      .join(", ");
    lines.push(`[도구 사용] ${summary}`);
    pendingTools = [];
    lastKind = "tools";
  };

  for (const { item } of entries) {
    const it = asRecord(item);
    if (!it) continue;
    switch (it.type) {
      case "user_message":
      case "assistant_message": {
        flushTools();
        const text = typeof it.text === "string" ? it.text : "";
        if (!text.trim()) break;
        const kind = it.type === "user_message" ? "사용자" : "에이전트";
        // Streamed replies can arrive as several consecutive chunks; merge them.
        if (lastKind === kind && lines.length > 0) {
          lines[lines.length - 1] += text;
        } else {
          lines.push(`[${kind}] ${text}`);
        }
        lastKind = kind;
        break;
      }
      case "tool_call":
        if (typeof it.name === "string") pendingTools.push(it.name);
        break;
      case "todo": {
        flushTools();
        const items = Array.isArray(it.items) ? it.items : [];
        const rendered = items
          .map((t) => {
            const r = asRecord(t);
            if (!r) return null;
            const done = r.completed === true || r.status === "completed";
            const text = r.text ?? r.content ?? r.title ?? "";
            return `  - [${done ? "x" : " "}] ${String(text)}`;
          })
          .filter(Boolean);
        if (rendered.length) lines.push(`[할 일 목록]\n${rendered.join("\n")}`);
        lastKind = "todo";
        break;
      }
      case "error":
        flushTools();
        lines.push(`[오류] ${String(it.message ?? "")}`);
        lastKind = "error";
        break;
      default:
        lastKind = null;
        break;
    }
  }
  flushTools();
  return lines.map((l) => clip(l, 6_000)).join("\n\n");
}

function lastTurns(entries: TimelineEntry[], n: number): TimelineEntry[] {
  const order: string[] = [];
  for (const e of entries) {
    const id = e.turnId ?? "";
    if (order[order.length - 1] !== id) order.push(id);
  }
  const keep = new Set(order.slice(-n));
  return entries.filter((e) => keep.has(e.turnId ?? ""));
}

function resolveClaudeBinary(): string {
  const override = process.env.PASEO_NEXT_PROMPT_CLAUDE;
  if (override) return override;
  const local = join(homedir(), ".local", "bin", "claude");
  return existsSync(local) ? local : "claude";
}

const liveChildren = new Set<ChildProcess>();

/** Kills any `claude` runs still in flight; called from the server cleanup. */
export async function stopAll(): Promise<void> {
  await Promise.all([...liveChildren].map((c) => terminateProcess(c).catch(() => {})));
  liveChildren.clear();
}

function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // A daemon started from inside Claude Code inherits these and the CLI may refuse to nest.
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  return env;
}

function runClaude(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawnProcess(
      resolveClaudeBinary(),
      [
        "-p",
        "--model",
        MODEL,
        "--effort",
        EFFORT,
        "--tools",
        "",
        "--setting-sources",
        "",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--no-session-persistence",
        "--output-format",
        "json",
        "--system-prompt",
        SYSTEM_PROMPT,
      ],
      { stdio: "pipe", cwd: tmpdir(), env: childEnv() },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      void terminateProcess(child);
      reject(new Error("Claude 응답 시간 초과"));
    }, TIMEOUT_MS);
    liveChildren.add(child);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (stdout += d));
    child.stderr.on("data", (d: string) => (stderr += d));
    // If claude exits before reading stdin, the write fails with EPIPE; `close` reports it.
    child.stdin.on("error", () => {});
    child.on("error", (err) => {
      clearTimeout(timer);
      liveChildren.delete(child);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      liveChildren.delete(child);
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = asRecord(JSON.parse(stdout));
      } catch {
        // fall through
      }
      if (
        !parsed ||
        parsed.is_error === true ||
        typeof parsed.result !== "string"
      ) {
        const detail =
          (parsed && String(parsed.result ?? "")) || stderr || stdout;
        reject(
          new Error(`claude 실행 실패 (code ${code}): ${detail.slice(0, 500)}`),
        );
        return;
      }
      const usage = asRecord(parsed.usage);
      console.log(
        `[next-prompt] cost=$${String(parsed.total_cost_usd)} in=${String(usage?.input_tokens)} cache_write=${String(usage?.cache_creation_input_tokens)} out=${String(usage?.output_tokens)}`,
      );
      resolve(parsed.result);
    });
    child.stdin.end(prompt);
  });
}

function cleanSuggestion(raw: string): string {
  let s = raw.trim();
  s = s.replace(/^```[a-z]*\n?|```$/g, "").trim();
  // Strip one wrapping pair of quotes, only when that quote appears nowhere else.
  const pairs: Record<string, string> = { '"': '"', "“": "”", "'": "'", "「": "」" };
  const close = pairs[s[0] ?? ""];
  if (close && s.length > 1 && s.endsWith(close)) {
    const inner = s.slice(1, -1);
    if (!inner.includes(s[0]!) && !inner.includes(close)) s = inner.trim();
  }
  return s;
}

export async function suggestNextPrompt(
  { agentId }: RpcInput<typeof suggestRpc>,
  { paseo }: PluginHandlerContext,
) {
  const timeline = paseo.agents.ref(agentId).timeline;

  const tail = await timeline.refetch({
    direction: "tail",
    limit: TAIL_ITEMS,
    wholeTurns: true,
  });
  const recent = lastTurns(tail.entries as TimelineEntry[], RECENT_TURNS);
  const recentText = renderEntries(recent);
  if (!recentText.trim()) throw new Error("추천할 대화 내용이 아직 없어요.");

  // The task goal: the agent's first user message, when it is not already in the recent turns.
  let goal = "";
  try {
    const head = await timeline.refetch({ direction: "after", limit: 5 });
    const first = (head.entries as TimelineEntry[]).find(
      (e) => asRecord(e.item)?.type === "user_message",
    );
    const firstText = String(asRecord(first?.item)?.text ?? "");
    if (firstText && !recentText.includes(firstText.slice(0, 200)))
      goal = clip(firstText, 4_000);
  } catch (err) {
    console.error("[next-prompt] could not read first message", err);
  }

  const prompt = [
    goal ? `## 작업 목표 (이 세션의 첫 요청)\n${goal}` : "",
    `## 최근 대화 (최근 ${RECENT_TURNS}턴)\n${clip(recentText, MAX_TRANSCRIPT_CHARS)}`,
    "## 지시\n위 내용을 바탕으로 사용자가 다음에 보낼 프롬프트 하나를 1~2문장으로, 본문만 출력해.",
  ]
    .filter(Boolean)
    .join("\n\n");

  const suggestion = cleanSuggestion(await runClaude(prompt));
  if (!suggestion) throw new Error("빈 추천이 돌아왔어요.");
  return { suggestion };
}
