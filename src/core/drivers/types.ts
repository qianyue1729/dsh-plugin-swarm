/**
 * Unified Execution Driver contract unifying:
 *   - Track 1: DSH in-process continuable agents (`ctx.subagents` + `ctx.llm` multi-vendor Coding Plans)
 *   - Track 2: Persistent out-of-process Coding Pilots (Antigravity ACP, Claude Code, Codex, OpenCode, Gemini CLI)
 *              with MCP Swarm tool injection, isolated Worktree cwd, 0700 temp-dir Coding Plan injection,
 *              and 60s idle 0-RAM hibernation + cold session/resume!
 */
import type {
  PilotDetectionStatus,
  SwarmBackendKind,
  SwarmCapability,
  SwarmModelOption,
} from '../../shared/types.ts'

export interface DriverTurnRequest {
  swarmId: string
  memberName: string
  sessionId: string | null
  cwd: string
  providerId: string
  modelId: string
  effort: string | null
  capability: SwarmCapability
  prompt: string
  /** Optional MCP bridge connection info for out-of-process Coding Pilots */
  mcp?: {
    bridgeScriptPath: string
    apiUrl: string
    token: string
  }
  /** Optional per-run Coding Plan override injected strictly into child env / 0700 temp dir */
  providerOverride?: {
    api: 'openai-completions' | 'openai-responses' | 'anthropic-messages'
    baseUrl: string
    apiKey: string
  }
  /** Optional parent session id for Track 1 DSH in-process subagent delegation */
  parentSessionId?: string | null
  /** Live execution transcript event stream (thoughts/CoT, streaming text deltas, tool calls, stdout, status) */
  onEvent?: (ev: {
    kind: 'thought' | 'tool_call' | 'tool_result' | 'assistant' | 'approval' | 'status' | 'stderr'
    title?: string | null
    text: string
    /** When true, `text` is a streaming token delta appended onto `streamId`. */
    delta?: boolean
    /** Stable id identifying one logical streaming block (e.g. a CoT block, answer block, or tool call). */
    streamId?: string | null
    /** Optional streaming lifecycle marker (`streaming` while generating, `done` when finalized). */
    status?: 'streaming' | 'done' | 'error' | null
    /** Optional elapsed ms for completed thought or tool blocks. */
    durationMs?: number | null
    /** Optional correlation id linking `tool_call` and `tool_result`. */
    toolCallId?: string | null
  }) => void
  /** Optional Swarm tool executor for in-process agentic tool-calling workers (`board_post`, `swarm_control`, etc.) */
  executeSwarmTool?: (toolName: string, args: Record<string, unknown>) => Promise<unknown>
  /** Interactive approval gate callback for high-risk or restricted actions */
  onApprovalRequest?: (req: {
    toolName: string
    kind: string
    summary: string
  }) => Promise<'allow' | 'deny'>
}

export interface DriverTurnResult {
  ok: boolean
  sessionId: string | null
  output: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  durationMs: number
  error?: string
  /** True when an in-process agentic tool loop reached its per-turn step cap while still executing tools. */
  truncatedByStepLimit?: boolean
}

export interface SwarmExecutionDriver {
  readonly backend: SwarmBackendKind
  readonly displayName: string
  readonly category: 'in-process' | 'acp' | 'cli'
  readonly readOnlySupported: boolean
  readonly supportsResume: boolean

  detect(): Promise<PilotDetectionStatus>
  listModels(): Promise<SwarmModelOption[]>

  /** Execute one turn (starting or cold-resuming the member's durable session). */
  runTurn(req: DriverTurnRequest): Promise<DriverTurnResult>

  /** Release any live OS child process while keeping sessionId for cold resume (0-RAM hibernation). */
  hibernate(swarmId: string, memberName: string): Promise<void>

  /** Stop and permanently dispose any resources for this member. */
  stop(swarmId: string, memberName: string): Promise<void>

  /** Current live OS subprocess count owned by this driver (0 for in-process). */
  activeSubprocessCount(): number
}
