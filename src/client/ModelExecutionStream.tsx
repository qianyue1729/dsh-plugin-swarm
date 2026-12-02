/**
 * Reusable Live Model Execution & Chain-of-Thought Inspector (`v0.4.0`):
 *  - Renders token-by-token streaming Chain-of-Thought (`thought`) as collapsible DeepSeek/Claude-style reasoning blocks
 *    with live duration timer, character counter, auto-expand while thinking, and one-click expand/collapse
 *  - Pairs `tool_call` + `tool_result` by `toolCallId` into sleek expandable tool execution cards
 *  - Renders streaming Markdown + true KaTeX MathML output with blinking cursor while generating
 *  - Displays interactive Approval Gate (`Allow Once` / `Deny`), `paused_quota` failover banner,
 *    and a direct steering composer to send instructions straight to this model!
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { SwarmMember, SwarmRouteSummary, SwarmTranscriptEvent } from '../shared/types.ts'
import { swarmApi } from './api.ts'
import { MathMarkdown } from './math-markdown.tsx'

export interface ModelExecutionStreamProps {
  swarmId: string
  member: SwarmMember
  /** Live merged transcript events for this member (pushed via SSE `swarm.transcript` & `swarm.transcript_delta`). */
  liveEvents: SwarmTranscriptEvent[]
  /** Optional close button (used when rendered inside slide-over Drawer). */
  onClose?: () => void
  /** Optional back button to return straight to the Orbital Graph after clicking a node. */
  onBackToGraph?: () => void
  onOpenSwitchModal: () => void
  onRespawn: () => void
  onJumpToChannel?: (channel: string) => void
  onRefreshSnapshot: () => Promise<void>
}

interface PairedToolItem {
  kind: 'tool_pair'
  id: number
  turnIndex: number
  toolName: string
  toolCallId: string | null
  inputText: string
  outputText: string | null
  status: 'streaming' | 'done' | 'error'
  durationMs: number | null
  createdAt: number
}

type RenderEntry =
  | { kind: 'event'; event: SwarmTranscriptEvent; turnIndex: number }
  | PairedToolItem

function formatDuration(ms?: number | null): string {
  if (!ms || ms <= 0) return ''
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

function formatRouteChip(route?: SwarmRouteSummary | null): string | null {
  if (!route) return null
  const pct = Math.round(route.confidence * 100)
  const src =
    route.source === 'failover'
      ? '熔断换路'
      : route.source === 'escalation'
        ? '升档'
        : route.source === 'spillover'
          ? '溢出'
          : route.source === 'local-4b'
            ? '4B'
            : route.source === 'explicit'
              ? '指定'
              : '规则'
  return `${src}→${route.tier} ${pct}%`
}

/** Merge historical DB rows with live SSE events (`swarm.transcript` + `swarm.transcript_delta`) cleanly. */
export function mergeTranscriptLists(
  base: readonly SwarmTranscriptEvent[],
  incoming: readonly SwarmTranscriptEvent[],
): SwarmTranscriptEvent[] {
  if (incoming.length === 0) return [...base]
  const byId = new Map<number, SwarmTranscriptEvent>()
  const byStreamId = new Map<string, number>()
  for (const ev of base) {
    byId.set(ev.id, ev)
    if (ev.streamId) byStreamId.set(ev.streamId, ev.id)
  }
  for (const ev of incoming) {
    const existingId = byId.has(ev.id)
      ? ev.id
      : ev.streamId && byStreamId.has(ev.streamId)
        ? byStreamId.get(ev.streamId)!
        : null
    if (existingId !== null) {
      const prev = byId.get(existingId)!
      const mergedText = ev.text.length >= prev.text.length ? ev.text : prev.text
      byId.set(existingId, {
        ...prev,
        ...ev,
        id: existingId,
        text: mergedText,
      })
    } else {
      byId.set(ev.id, ev)
      if (ev.streamId) byStreamId.set(ev.streamId, ev.id)
    }
  }
  return [...byId.values()].sort((a, b) => a.id - b.id)
}

function ThoughtBlock({
  event,
  defaultExpanded,
  forceExpanded,
}: {
  event: SwarmTranscriptEvent
  defaultExpanded: boolean
  forceExpanded: boolean | null
}): ReactNode {
  const isStreaming = event.status === 'streaming'
  const [expanded, setExpanded] = useState(isStreaming || defaultExpanded)
  const [liveSec, setLiveSec] = useState(0)

  useEffect(() => {
    if (isStreaming) setExpanded(true)
  }, [isStreaming])

  useEffect(() => {
    if (forceExpanded !== null) setExpanded(forceExpanded)
  }, [forceExpanded])

  useEffect(() => {
    if (!isStreaming) return
    const tick = () => setLiveSec(Math.max(0.1, (Date.now() - event.createdAt) / 1000))
    tick()
    const timer = window.setInterval(tick, 200)
    return () => window.clearInterval(timer)
  }, [isStreaming, event.createdAt])

  const durationText = isStreaming
    ? `${liveSec.toFixed(1)}s`
    : formatDuration(event.durationMs ?? (event.updatedAt ? Math.max(100, event.updatedAt - event.createdAt) : null))
  const charCount = event.text.length
  const previewLine = event.text.replace(/\s+/g, ' ').trim().slice(0, 110)

  return (
    <div
      className="dsh-swarm-cot-card"
      data-streaming={isStreaming ? 'true' : 'false'}
      data-testid="dsh-swarm-cot-block"
    >
      <button
        type="button"
        className="dsh-swarm-cot-header"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
      >
        <span className="dsh-swarm-cot-icon" aria-hidden="true">
          {isStreaming ? <span className="dsh-swarm-dot dsh-swarm-dot-pulse" style={{ background: 'var(--sw-accent)' }} /> : '✦'}
        </span>
        <span className="dsh-swarm-cot-title">
          {isStreaming ? '深度思考中' : '已深度思考'}
          {durationText ? ` (${durationText})` : ''}
        </span>
        <span className="dsh-swarm-cot-meta">
          {event.title && event.title !== '深度思考 (Chain of Thought)' ? `${event.title} · ` : ''}
          {charCount} 字
        </span>
        <span className="dsh-swarm-cot-chevron">{expanded ? '▾ 收起思维链' : '▸ 展开思维链'}</span>
      </button>

      {!expanded && previewLine && (
        <div className="dsh-swarm-cot-preview" onClick={() => setExpanded(true)}>
          {previewLine}
          {event.text.length > 110 ? '…' : ''}
        </div>
      )}

      {expanded && (
        <div className="dsh-swarm-cot-body">
          <div className="dsh-swarm-cot-rail" />
          <div className="dsh-swarm-cot-text">
            {event.text}
            {isStreaming && <span className="dsh-swarm-stream-cursor" aria-hidden="true" />}
          </div>
        </div>
      )}
    </div>
  )
}

function ToolCallCard({ item }: { item: PairedToolItem }): ReactNode {
  const [open, setOpen] = useState(item.status === 'error' || item.status === 'streaming')
  const previewArg = item.inputText.replace(/\s+/g, ' ').trim().slice(0, 90)
  const tone = item.status === 'error' ? 'rose' : item.status === 'streaming' ? 'amber' : 'emerald'
  const statusGlyph = item.status === 'error' ? '✕ 失败' : item.status === 'streaming' ? '⟳ 执行中' : '✓ 完成'

  return (
    <div className="dsh-swarm-tool-card" data-status={item.status} data-testid="dsh-swarm-tool-card">
      <button type="button" className="dsh-swarm-tool-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="dsh-swarm-pill" data-tone={tone} style={{ fontSize: 10 }}>
          {statusGlyph}
        </span>
        <strong className="dsh-swarm-mono" style={{ fontSize: 11.5, color: 'var(--sw-accent)' }}>
          {item.toolName}
        </strong>
        {previewArg && (
          <span className="dsh-swarm-mono dsh-swarm-tool-arg-preview">
            {previewArg}
            {item.inputText.length > 90 ? '…' : ''}
          </span>
        )}
        <span className="dsh-swarm-mono" style={{ marginLeft: 'auto', fontSize: 10.5, color: 'var(--sw-text-dim)' }}>
          {item.durationMs ? `${formatDuration(item.durationMs)} · ` : ''}
          {open ? '▾' : '▸'}
        </span>
      </button>

      {open && (
        <div className="dsh-swarm-tool-body">
          <div className="dsh-swarm-tool-section-label">INPUT / 调用参数</div>
          <pre className="dsh-swarm-trace-pre">{item.inputText || '{}'}</pre>
          {item.outputText !== null && (
            <>
              <div className="dsh-swarm-tool-section-label" style={{ marginTop: 6 }}>
                OUTPUT / 执行输出
              </div>
              <pre className="dsh-swarm-trace-pre" style={{ borderColor: item.status === 'error' ? 'rgba(244,63,94,0.35)' : undefined }}>
                {item.outputText}
              </pre>
            </>
          )}
        </div>
      )}
    </div>
  )
}

export function ModelExecutionStream({
  swarmId,
  member,
  liveEvents,
  onClose,
  onBackToGraph,
  onOpenSwitchModal,
  onRespawn,
  onJumpToChannel,
  onRefreshSnapshot,
}: ModelExecutionStreamProps): ReactNode {
  const [baseEvents, setBaseEvents] = useState<SwarmTranscriptEvent[]>([])
  const [loading, setLoading] = useState(true)
  const [acting, setActing] = useState(false)
  const [showThoughts, setShowThoughts] = useState(true)
  const [showTools, setShowTools] = useState(true)
  const [forceCotState, setForceCotState] = useState<boolean | null>(null)
  const [autoFollow, setAutoFollow] = useState(true)
  const [briefExpanded, setBriefExpanded] = useState(false)

  // Direct steering composer
  const [steerText, setSteerText] = useState('')
  const [sendingSteer, setSendingSteer] = useState(false)
  const [steerNotice, setSteerNotice] = useState<string | null>(null)

  const feedRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let active = true
    setLoading(true)
    setForceCotState(null)
    setSteerNotice(null)
    void swarmApi
      .getTranscript(swarmId, member.name)
      .then((rows) => {
        if (active) setBaseEvents(rows)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [swarmId, member.name])

  const events = useMemo(() => {
    const memberLive = liveEvents.filter((e) => e.swarmId === swarmId && e.memberName === member.name)
    return mergeTranscriptLists(baseEvents, memberLive)
  }, [baseEvents, liveEvents, swarmId, member.name])

  const counts = useMemo(() => {
    let thoughts = 0
    let tools = 0
    let streaming = false
    for (const e of events) {
      if (e.kind === 'thought') thoughts += 1
      if (e.kind === 'tool_call') tools += 1
      if (e.status === 'streaming') streaming = true
    }
    return { thoughts, tools, streaming }
  }, [events])

  // Pair `tool_call` + `tool_result` by `toolCallId` (or immediate adjacency) & group cleanly by turnIndex
  const renderGroups = useMemo(() => {
    const entries: RenderEntry[] = []
    const toolIndexByCallId = new Map<string, number>()

    for (const ev of events) {
      const turnIndex = ev.turnIndex ?? 1
      if (ev.kind === 'thought' && !showThoughts) continue
      if ((ev.kind === 'tool_call' || ev.kind === 'tool_result') && !showTools) continue

      if (ev.kind === 'tool_call') {
        const pair: PairedToolItem = {
          kind: 'tool_pair',
          id: ev.id,
          turnIndex,
          toolName: ev.title || 'tool',
          toolCallId: ev.toolCallId ?? null,
          inputText: ev.text,
          outputText: null,
          status: ev.status === 'error' ? 'error' : ev.status === 'streaming' ? 'streaming' : 'done',
          durationMs: ev.durationMs ?? null,
          createdAt: ev.createdAt,
        }
        const idx = entries.push(pair) - 1
        if (ev.toolCallId) toolIndexByCallId.set(ev.toolCallId, idx)
        continue
      }

      if (ev.kind === 'tool_result') {
        let matchedIdx: number | undefined
        if (ev.toolCallId && toolIndexByCallId.has(ev.toolCallId)) {
          matchedIdx = toolIndexByCallId.get(ev.toolCallId)
        } else {
          // Pair with most recent unmatched tool_call in same turn
          for (let i = entries.length - 1; i >= 0; i--) {
            const cand = entries[i]!
            if (cand.kind === 'tool_pair' && cand.outputText === null && cand.turnIndex === turnIndex) {
              matchedIdx = i
              break
            }
          }
        }
        if (matchedIdx !== undefined) {
          const prev = entries[matchedIdx] as PairedToolItem
          entries[matchedIdx] = {
            ...prev,
            outputText: ev.text,
            status: ev.status === 'error' ? 'error' : 'done',
            durationMs: ev.durationMs ?? Math.max(1, ev.createdAt - prev.createdAt),
          }
          continue
        }
      }

      entries.push({ kind: 'event', event: ev, turnIndex })
    }

    // Group into turns
    const groups: Array<{ turnIndex: number; modelLabel: string | null; items: RenderEntry[] }> = []
    for (const entry of entries) {
      const last = groups[groups.length - 1]
      const modelLabel = entry.kind === 'event' ? (entry.event.modelLabel ?? null) : null
      if (!last || last.turnIndex !== entry.turnIndex) {
        groups.push({ turnIndex: entry.turnIndex, modelLabel, items: [entry] })
      } else {
        if (!last.modelLabel && modelLabel) last.modelLabel = modelLabel
        last.items.push(entry)
      }
    }
    return groups
  }, [events, showThoughts, showTools])

  // Find last thought event id so the latest reasoning chain defaults expanded on inspect
  const latestThoughtId = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]!.kind === 'thought') return events[i]!.id
    }
    return null
  }, [events])

  // Smooth auto-scroll on live token deltas & clear stale steering notice once output arrives
  const lastEventLength = events.length > 0 ? events[events.length - 1]!.text.length : 0
  useEffect(() => {
    if (autoFollow && feedRef.current) {
      feedRef.current.scrollTop = feedRef.current.scrollHeight
    }
  }, [autoFollow, events.length, lastEventLength])

  useEffect(() => {
    if (!steerNotice) return
    const timer = window.setTimeout(() => setSteerNotice(null), 3500)
    return () => window.clearTimeout(timer)
  }, [steerNotice])

  const prevEventCountRef = useRef(events.length)
  useEffect(() => {
    if (events.length > prevEventCountRef.current && steerNotice) {
      setSteerNotice(null)
    }
    prevEventCountRef.current = events.length
  }, [events.length, steerNotice])

  const handleApproval = async (decision: 'allow' | 'deny') => {
    setActing(true)
    try {
      await swarmApi.resolveApproval(swarmId, member.name, decision)
      await onRefreshSnapshot()
      const fresh = await swarmApi.getTranscript(swarmId, member.name)
      setBaseEvents(fresh)
    } finally {
      setActing(false)
    }
  }

  const handleSendSteer = async () => {
    if (!steerText.trim()) return
    setSendingSteer(true)
    setSteerNotice(null)
    try {
      await swarmApi.sendMemberMessage(swarmId, member.name, steerText.trim())
      setSteerText('')
      setSteerNotice(`已投递指令至 @${member.name}，等待模型唤醒处理`)
      await onRefreshSnapshot()
    } catch (err) {
      setSteerNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setSendingSteer(false)
    }
  }

  const routeChip = formatRouteChip(member.lastRoute)
  const cachePct =
    member.inputTokens > 0 ? Math.round((member.cacheReadTokens / member.inputTokens) * 100) : 0

  return (
    <div className="dsh-swarm-exec-root" data-testid="dsh-swarm-model-stream">
      {/* Rich Model & Task Header */}
      <div className="dsh-swarm-exec-header">
        <div className="dsh-swarm-exec-head-top">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
            {onBackToGraph && (
              <button
                type="button"
                className="dsh-swarm-btn dsh-swarm-btn-sm"
                data-testid="dsh-swarm-back-to-graph"
                onClick={onBackToGraph}
                title="返回星轨图谱"
              >
                ← 星轨图谱
              </button>
            )}
            <strong style={{ fontSize: 15, color: 'var(--sw-text)' }}>@{member.name}</strong>
            <span className="dsh-swarm-pill" data-tone="accent">
              {member.providerId} / {member.modelLabel}
            </span>
            {member.effort && (
              <span className="dsh-swarm-pill" data-tone="violet">
                effort: {member.effort}
              </span>
            )}
            {routeChip && (
              <span className="dsh-swarm-pill" data-tone={member.lastRoute?.source === 'failover' ? 'rose' : 'cyan'}>
                {routeChip}
              </span>
            )}
            {member.state === 'working' ? (
              <span className="dsh-swarm-pill" data-tone="emerald">
                <span className="dsh-swarm-dot dsh-swarm-dot-pulse" />
                {member.liveActivity || '实时流式执行中'}
              </span>
            ) : member.state === 'hibernated' ? (
              <span className="dsh-swarm-pill" data-tone="violet">
                0-RAM 休眠
              </span>
            ) : member.state === 'error' ? (
              <span className="dsh-swarm-pill" data-tone="rose">
                异常
              </span>
            ) : member.state === 'waiting' ? (
              <span className="dsh-swarm-pill" data-tone="amber">
                待命
              </span>
            ) : null}
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {member.role !== 'coordinator' && member.state !== 'killed' && (
              <>
                <button type="button" className="dsh-swarm-btn dsh-swarm-btn-sm" onClick={onOpenSwitchModal}>
                  ⇄ 换模型
                </button>
                <button type="button" className="dsh-swarm-btn dsh-swarm-btn-sm" onClick={onRespawn}>
                  ↻ 升档重启
                </button>
              </>
            )}
            {onJumpToChannel && member.channels[0] && (
              <button
                type="button"
                className="dsh-swarm-btn dsh-swarm-btn-sm"
                onClick={() => onJumpToChannel(member.channels[0]!)}
              >
                #{member.channels[0]}
              </button>
            )}
            {onClose && (
              <button type="button" className="dsh-swarm-btn dsh-swarm-btn-sm" onClick={onClose}>
                × 关闭
              </button>
            )}
          </div>
        </div>

        {/* Metadata Strip */}
        <div className="dsh-swarm-exec-meta">
          <span>驱动: {member.backend}</span>
          <span>·</span>
          <span>分支: {member.workspace.branch ?? '主工作区'}</span>
          {member.workspace.commits > 0 && <span>(+{member.workspace.commits} commits)</span>}
          <span>·</span>
          <span>
            {member.turns} 轮 · {formatTokens(member.inputTokens + member.outputTokens)} tok
            {cachePct > 0 ? ` (缓存 ${cachePct}%)` : ''} · ${member.estimatedCostUsd.toFixed(4)}
          </span>
        </div>

        {/* Current Task Brief */}
        {member.brief && (
          <div
            className="dsh-swarm-exec-brief"
            data-expanded={briefExpanded ? 'true' : 'false'}
            onClick={() => setBriefExpanded((v) => !v)}
            title="点击展开或折叠任务目标"
          >
            <span className="dsh-swarm-exec-brief-tag">当前任务</span>
            <span>{member.brief}</span>
          </div>
        )}

        {/* Filter & CoT Toolbar */}
        <div className="dsh-swarm-exec-toolbar">
          <button
            type="button"
            className="dsh-swarm-chip"
            data-active={showThoughts}
            onClick={() => setShowThoughts((v) => !v)}
          >
            ✦ 思维链 ({counts.thoughts})
          </button>
          <button
            type="button"
            className="dsh-swarm-chip"
            data-active={showTools}
            onClick={() => setShowTools((v) => !v)}
          >
            ⚙ 工具调用 ({counts.tools})
          </button>
          {counts.thoughts > 0 && showThoughts && (
            <button
              type="button"
              className="dsh-swarm-chip"
              onClick={() => setForceCotState((prev) => (prev === true ? false : true))}
            >
              {forceCotState === true ? '折叠全部思考' : '展开全部思考'}
            </button>
          )}
          <label
            style={{
              marginLeft: 'auto',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              fontSize: 11,
              color: '#94a0b8',
              cursor: 'pointer',
            }}
          >
            <input type="checkbox" checked={autoFollow} onChange={(e) => setAutoFollow(e.target.checked)} />
            跟随流式滚动
          </label>
        </div>
      </div>

      {/* Pending Interactive Approval Banner */}
      {member.pendingApproval && (
        <div className="dsh-swarm-approval-banner">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <strong style={{ color: '#fcd34d' }}>⚠ 等待人工审批：{member.pendingApproval.toolName}</strong>
            <span className="dsh-swarm-pill" data-tone="amber">
              {member.pendingApproval.kind}
            </span>
          </div>
          <div className="dsh-swarm-mono" style={{ fontSize: 11.5, color: '#fef3c7', wordBreak: 'break-all' }}>
            {member.pendingApproval.summary}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="dsh-swarm-btn dsh-swarm-btn-primary dsh-swarm-btn-sm"
              disabled={acting}
              onClick={() => void handleApproval('allow')}
            >
              ✓ 单次放行 (Allow Once)
            </button>
            <button
              type="button"
              className="dsh-swarm-btn dsh-swarm-btn-danger dsh-swarm-btn-sm"
              disabled={acting}
              onClick={() => void handleApproval('deny')}
            >
              ✕ 拒绝操作 (Deny)
            </button>
          </div>
        </div>
      )}

      {/* Quota Exhausted Banner */}
      {member.state === 'paused_quota' && (
        <div className="dsh-swarm-quota-banner">
          <div style={{ fontWeight: 700, color: '#fda4af' }}>⚡ 429 额度耗尽暂停 (paused_quota)</div>
          <div style={{ fontSize: 11.5, color: '#fecdd3' }}>
            {member.quotaError || member.error || '当前厂商额度不足，请切换至其他健康模型继续执行。'}
          </div>
          <div>
            <button type="button" className="dsh-swarm-btn dsh-swarm-btn-primary dsh-swarm-btn-sm" onClick={onOpenSwitchModal}>
              ✨ 切换健康备用模型恢复
            </button>
          </div>
        </div>
      )}

      {/* Streaming Turn Feed */}
      <div className="dsh-swarm-exec-feed" ref={feedRef}>
        {loading ? (
          <div className="dsh-swarm-empty">正在加载 @{member.name} 的执行流与思维链...</div>
        ) : renderGroups.length === 0 ? (
          <div className="dsh-swarm-empty">
            <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--sw-text)' }}>@{member.name} 尚无执行流输出</div>
            <div style={{ fontSize: 12, maxWidth: 420 }}>
              当该模型开始推理、调用 Shell/文件工具或流式生成代码与结论时，思维链（CoT）、工具执行卡片与实时流式输出将在此逐字呈现。你也可以在下方直接向它发送指令。
            </div>
          </div>
        ) : (
          renderGroups.map((group) => (
            <div key={group.turnIndex} className="dsh-swarm-turn-group">
              <div className="dsh-swarm-turn-divider">
                <span>
                  Turn #{group.turnIndex}
                  {group.modelLabel ? ` · ${group.modelLabel}` : ` · ${member.modelLabel}`}
                </span>
              </div>

              {group.items.map((entry) => {
                if (entry.kind === 'tool_pair') {
                  return <ToolCallCard key={`tool-${entry.id}`} item={entry} />
                }
                const ev = entry.event
                if (ev.kind === 'thought') {
                  return (
                    <ThoughtBlock
                      key={`cot-${ev.id}`}
                      event={ev}
                      defaultExpanded={ev.id === latestThoughtId}
                      forceExpanded={forceCotState}
                    />
                  )
                }
                if (ev.kind === 'assistant') {
                  const isStreaming = ev.status === 'streaming'
                  return (
                    <div
                      key={`out-${ev.id}`}
                      className="dsh-swarm-assistant-block"
                      data-streaming={isStreaming ? 'true' : 'false'}
                      data-testid="dsh-swarm-assistant-block"
                    >
                      <div className="dsh-swarm-assistant-head">
                        <span className="dsh-swarm-pill" data-tone={isStreaming ? 'emerald' : 'cyan'}>
                          {isStreaming ? '流式生成中' : '模型输出'}
                        </span>
                        <span className="dsh-swarm-mono" style={{ fontSize: 10.5, color: 'var(--sw-text-dim)' }}>
                          {ev.modelLabel || member.modelLabel}
                          {ev.durationMs ? ` · ${formatDuration(ev.durationMs)}` : ''} ·{' '}
                          {new Date(ev.createdAt).toLocaleTimeString()}
                        </span>
                      </div>
                      <div className="dsh-swarm-assistant-body">
                        <MathMarkdown text={ev.text} />
                        {isStreaming && <span className="dsh-swarm-stream-cursor" aria-hidden="true" />}
                      </div>
                    </div>
                  )
                }
                if (ev.kind === 'status' || ev.kind === 'approval') {
                  return (
                    <div key={`st-${ev.id}`} className="dsh-swarm-status-note" data-kind={ev.kind}>
                      <span className="dsh-swarm-pill" data-tone={ev.kind === 'approval' ? 'amber' : 'cyan'} style={{ fontSize: 10 }}>
                        {ev.kind === 'approval' ? '权限门禁' : ev.title || '状态'}
                      </span>
                      <span style={{ fontSize: 12, color: 'var(--sw-text-muted)' }}>{ev.text}</span>
                      <span className="dsh-swarm-mono" style={{ marginLeft: 'auto', fontSize: 10, color: 'var(--sw-text-dim)' }}>
                        {new Date(ev.createdAt).toLocaleTimeString()}
                      </span>
                    </div>
                  )
                }
                return (
                  <div key={`raw-${ev.id}`} className="dsh-swarm-trace-item" data-kind={ev.kind}>
                    <div className="dsh-swarm-trace-head">
                      <span className="dsh-swarm-pill" data-tone="rose">
                        {ev.title || ev.kind}
                      </span>
                      <span className="dsh-swarm-mono" style={{ fontSize: 10.5, color: '#64748b' }}>
                        {new Date(ev.createdAt).toLocaleTimeString()}
                      </span>
                    </div>
                    <pre className="dsh-swarm-trace-pre">{ev.text}</pre>
                  </div>
                )
              })}
            </div>
          ))
        )}
      </div>

      {/* Direct Steering Composer */}
      {member.state !== 'killed' && (
        <div className="dsh-swarm-exec-composer">
          {steerNotice && (
            <div style={{ fontSize: 11, color: '#86efac', marginBottom: 4 }}>{steerNotice}</div>
          )}
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              className="dsh-swarm-input"
              value={steerText}
              onChange={(e) => setSteerText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void handleSendSteer()
                }
              }}
              placeholder={`直接向 @${member.name} (${member.modelLabel}) 发送追问、纠偏或新任务...`}
              disabled={sendingSteer}
            />
            <button
              type="button"
              className="dsh-swarm-btn dsh-swarm-btn-primary"
              disabled={sendingSteer || !steerText.trim()}
              onClick={() => void handleSendSteer()}
            >
              {sendingSteer ? '发送中...' : '发送指令'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
