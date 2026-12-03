/**
 * Native DeepSeek Harness Swarm Workbench & Dashboard (`v0.4.0`):
 *   - Runs natively in BOTH DSH's full-width Center Main Stage (`mode="main"`, from left sidebar "蜂群调度")
 *     AND DSH's Right-Sidebar Companion Tab (`mode="sidebar"`) AND `/api/dsh-swarm/preview` (`standalone`)!
 *   - Left Split-Pane Workbench Rail (in wide / main mode):
 *       1) Multi-Swarm Switcher (点击切换不同的蜂群任务，实时显示活跃数与成本)
 *       2) Per-Squad Model & Agent Roster (点击任意模型立即在右侧展开流式输出、思维链 CoT 与工具调用细节)
 *   - 6 First-Class Views:
 *       1) 实时透视 (Live): Token-by-token streaming output + collapsible Chain-of-Thought + paired Tool Cards + direct steering
 *       2) 总览 (Overview): Goal, 4 Telemetry Bento KPIs, Squads + One-Click Retro, Plan Tasks, Screenshot Gallery
 *       3) 消息板 (Board): Channel Firewall Chips, Noise Reduction %, True KaTeX MathML, Lightbox, Human Composer
 *       4) 成员 (Members): Route Badges, State Badges, Live Stream Inspector, SwitchModelModal (AI Route Advice)
 *       5) 协作图谱 (Graph): Organic-Growth 60fps Orbital & Tree Graph + Hover Spotlight + Click-to-Stream
 *       6) 接入与额度 (Pilots): 6 Pilots + 5-Vendor Real Quota Probes & Pace Forecast + 9 Coding Plan Presets + DSH YAML Patch
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type {
  SwarmCatalogSnapshot,
  SwarmMember,
  SwarmRouteSummary,
  SwarmSnapshot,
  SwarmSummary,
  SwarmTranscriptEvent,
} from '../shared/types.ts'
import { swarmApi } from './api.ts'
import { LiveTranscriptDrawer } from './LiveTranscriptDrawer.tsx'
import { MathMarkdown } from './math-markdown.tsx'
import { ModelExecutionStream } from './ModelExecutionStream.tsx'
import { OrbitalGraph } from './OrbitalGraph.tsx'
import { PilotsConfigPanel } from './PilotsConfigPanel.tsx'
import { SwitchModelModal } from './SwitchModelModal.tsx'
import './swarm-dashboard.css'

export type DashboardTab = 'live' | 'overview' | 'board' | 'members' | 'graph' | 'pilots'

export interface SwarmDashboardProps {
  sessionId?: string
  defaultWorkspacePath?: string
  standalone?: boolean
  mode?: 'main' | 'sidebar'
  initialSwarmId?: string | null
  initialMemberName?: string | null
  initialTab?: DashboardTab
  onFocusChange?: (focus: { swarmId: string | null; memberName: string | null; tab: DashboardTab }) => void
  onBackToChat?: () => void
  onOpenMainWorkbench?: () => void
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

function stateTone(state: SwarmMember['state']): 'emerald' | 'amber' | 'violet' | 'rose' | 'cyan' {
  switch (state) {
    case 'working':
      return 'emerald'
    case 'waiting':
    case 'awaiting':
      return 'amber'
    case 'hibernated':
      return 'violet'
    case 'paused_quota':
    case 'error':
    case 'killed':
      return 'rose'
    default:
      return 'cyan'
  }
}

function stateLabel(state: SwarmMember['state']): string {
  switch (state) {
    case 'working':
      return '执行中'
    case 'waiting':
      return '待命 (0-Token)'
    case 'hibernated':
      return '深眠 (0-RAM)'
    case 'awaiting':
      return '待审批'
    case 'paused_quota':
      return '限流暂停 (429)'
    case 'stopped':
      return '已停止'
    case 'killed':
      return '已终止'
    case 'error':
      return '异常'
  }
}

function roleLabel(role: SwarmMember['role']): string {
  switch (role) {
    case 'coordinator':
      return '总指挥 (+2)'
    case 'squad_lead':
      return '小组主管 (MT)'
    case 'verifier':
      return '验收员 (ReadOnly)'
    default:
      return '执行员 (Worker)'
  }
}

function formatRouteBadge(route?: SwarmRouteSummary | null): string | null {
  if (!route) return null
  const pct = Math.round(route.confidence * 100)
  const prefix =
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
  return `${prefix}→${route.tier} ${pct}%`
}

export function SwarmDashboard({
  sessionId,
  defaultWorkspacePath,
  standalone = false,
  mode,
  initialSwarmId,
  initialMemberName,
  initialTab,
  onFocusChange,
  onBackToChat,
  onOpenMainWorkbench,
}: SwarmDashboardProps): ReactNode {
  const effectiveMode: 'main' | 'sidebar' = mode ?? (standalone ? 'main' : 'sidebar')
  const isMainStage = effectiveMode === 'main'

  // In sidebar mode (docked beside DSH chat), showcase the Orbital Graph first (Antigravity side-dashboard parity!)
  const [activeTab, setActiveTab] = useState<DashboardTab>(initialTab ?? (isMainStage ? 'live' : 'graph'))
  const [returnToGraph, setReturnToGraph] = useState(false)
  const [swarms, setSwarms] = useState<SwarmSummary[]>([])
  const [selectedSwarmId, setSelectedSwarmId] = useState<string | null>(initialSwarmId ?? null)
  const [snapshot, setSnapshot] = useState<SwarmSnapshot | null>(null)
  const [catalog, setCatalog] = useState<SwarmCatalogSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  // Currently selected model/member for the Live Inspector (always populated when snapshot loads!)
  const [selectedMemberName, setSelectedMemberName] = useState<string | null>(initialMemberName ?? null)
  // Live streaming transcript events coalesced over SSE (`swarm.transcript` + `swarm.transcript_delta`)
  const [liveTranscripts, setLiveTranscripts] = useState<SwarmTranscriptEvent[]>([])
  // Real-time activity hints pushed from streaming deltas before next snapshot refresh
  const [streamActivityMap, setStreamActivityMap] = useState<Record<string, string>>({})
  // Slide-over drawer (used in narrow sidebar mode or when triggered over non-live tabs)
  const [drawerMemberName, setDrawerMemberName] = useState<string | null>(null)
  const [switchModalMemberName, setSwitchModalMemberName] = useState<string | null>(null)
  const [lightboxShot, setLightboxShot] = useState<{ url: string; path: string; caption: string | null } | null>(null)

  // Board tab state
  const [selectedChannel, setSelectedChannel] = useState<string>('all')
  const [boardSearch, setBoardSearch] = useState('')
  const [composerText, setComposerText] = useState('')
  const [composerChannel, setComposerChannel] = useState<string>('exec')
  const [posting, setPosting] = useState(false)

  // New Swarm modal
  const [showNewModal, setShowNewModal] = useState(false)
  const [newTitle, setNewTitle] = useState('')
  const [newTask, setNewTask] = useState('')
  const [newWorkspace, setNewWorkspace] = useState(defaultWorkspacePath || '')
  const [startingSwarm, setStartingSwarm] = useState(false)

  // Memory modal
  const [showMemoryModal, setShowMemoryModal] = useState(false)
  const [memoryScope, setMemoryScope] = useState<string>('global')
  const [memoryContent, setMemoryContent] = useState('')
  const [savingMemory, setSavingMemory] = useState(false)

  useEffect(() => {
    if (defaultWorkspacePath && !newWorkspace) {
      setNewWorkspace(defaultWorkspacePath)
    }
  }, [defaultWorkspacePath, newWorkspace])

  const refreshCatalog = useCallback(async (force = false) => {
    try {
      const cat = await swarmApi.getCatalog(force)
      setCatalog(cat)
    } catch {
      // Non-fatal
    }
  }, [])

  const knownSwarmIdsRef = useRef<Set<string> | null>(null)

  const refreshSwarmList = useCallback(async () => {
    try {
      const list = await swarmApi.listSwarms()
      if (knownSwarmIdsRef.current === null) {
        knownSwarmIdsRef.current = new Set(list.map((s) => s.id))
      } else {
        for (const s of list) knownSwarmIdsRef.current.add(s.id)
      }
      setSwarms(list)
      setSelectedSwarmId((prev) => {
        if (prev && list.some((s) => s.id === prev)) return prev
        return list[0]?.id ?? null
      })
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  const refreshSnapshot = useCallback(async (swarmId: string | null) => {
    if (!swarmId) {
      setSnapshot(null)
      return
    }
    try {
      const snap = await swarmApi.getSnapshot(swarmId)
      setSnapshot(snap)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  // Auto-select best default member whenever swarm switches (prefer working / awaiting / non-coordinator / first)
  useEffect(() => {
    if (!snapshot || snapshot.members.length === 0) {
      setSelectedMemberName(null)
      return
    }
    setSelectedMemberName((prev) => {
      if (prev && snapshot.members.some((m) => m.name === prev)) return prev
      const working = snapshot.members.find((m) => m.state === 'working' && m.role !== 'coordinator')
      const awaiting = snapshot.members.find((m) => m.state === 'awaiting')
      const nonCoord = snapshot.members.find((m) => m.role !== 'coordinator')
      return (working ?? awaiting ?? nonCoord ?? snapshot.members[0])!.name
    })
  }, [snapshot])

  useEffect(() => {
    void refreshSwarmList()
    void refreshCatalog(false)
    const unsub = swarmApi.subscribeEvents((ev) => {
      if (ev.type === 'catalog.updated') {
        void refreshCatalog(false)
      } else if (ev.type === 'swarm.transcript') {
        setLiveTranscripts((prev) => {
          const idx = prev.findIndex((x) => x.id === ev.event.id)
          if (idx >= 0) {
            const copy = [...prev]
            copy[idx] = ev.event
            return copy
          }
          return [...prev.slice(-300), ev.event]
        })
        if (ev.event.kind === 'tool_call') {
          setStreamActivityMap((m) => ({
            ...m,
            [`${ev.swarmId}:${ev.event.memberName}`]: `调用 ${ev.event.title || 'tool'}...`,
          }))
        }
      } else if (ev.type === 'swarm.transcript_delta') {
        // Real-time token-by-token CoT & streaming output coalescing!
        setLiveTranscripts((prev) => {
          const idx = prev.findIndex(
            (x) =>
              x.id === ev.id ||
              (ev.streamId && x.swarmId === ev.swarmId && x.memberName === ev.memberName && x.streamId === ev.streamId),
          )
          if (idx >= 0) {
            const existing = prev[idx]!
            const copy = [...prev]
            copy[idx] = {
              ...existing,
              id: ev.id,
              text: ev.delta ? existing.text + ev.delta : existing.text,
              title: ev.title ?? existing.title,
              status: ev.status ?? existing.status,
              durationMs: ev.durationMs ?? existing.durationMs,
              modelLabel: ev.modelLabel ?? existing.modelLabel,
              updatedAt: ev.updatedAt,
            }
            return copy
          }
          return [
            ...prev.slice(-300),
            {
              id: ev.id,
              swarmId: ev.swarmId,
              memberName: ev.memberName,
              kind: ev.kind,
              title: ev.title ?? null,
              text: ev.delta,
              streamId: ev.streamId,
              turnIndex: ev.turnIndex ?? null,
              status: ev.status ?? 'streaming',
              durationMs: ev.durationMs ?? null,
              modelLabel: ev.modelLabel ?? null,
              toolCallId: ev.toolCallId ?? null,
              createdAt: ev.createdAt,
              updatedAt: ev.updatedAt,
            },
          ]
        })
        const actKey = `${ev.swarmId}:${ev.memberName}`
        setStreamActivityMap((m) => {
          if (ev.status === 'done' || ev.status === 'error') {
            if (!(actKey in m)) return m
            const copy = { ...m }
            delete copy[actKey]
            return copy
          }
          const label = ev.kind === 'thought' ? '深度思考中...' : ev.kind === 'assistant' ? '流式输出中...' : '执行中...'
          if (m[actKey] === label) return m
          return { ...m, [actKey]: label }
        })
      } else if (ev.type === 'swarm.updated' || ev.type === 'swarm.post' || ev.type === 'swarm.member') {
        const isBrandNewActive =
          ev.type === 'swarm.updated' &&
          knownSwarmIdsRef.current !== null &&
          !knownSwarmIdsRef.current.has(ev.summary.id) &&
          ev.summary.status === 'active' &&
          Date.now() - ev.summary.updatedAt < 15_000
        if (isBrandNewActive && knownSwarmIdsRef.current) {
          knownSwarmIdsRef.current.add(ev.summary.id)
        }
        void refreshSwarmList()
        if (isBrandNewActive) {
          setSelectedSwarmId(ev.swarmId)
          setSelectedMemberName('coordinator')
          void refreshSnapshot(ev.swarmId)
        } else {
          setSelectedSwarmId((curr) => {
            const targetId = curr || ev.swarmId
            if (targetId === ev.swarmId) {
              void refreshSnapshot(targetId)
            }
            return curr ?? ev.swarmId
          })
        }
      }
    })
    return unsub
  }, [refreshCatalog, refreshSnapshot, refreshSwarmList])

  useEffect(() => {
    setLiveTranscripts([])
    setDrawerMemberName(null)
    void refreshSnapshot(selectedSwarmId)
  }, [selectedSwarmId, refreshSnapshot])

  const channels = useMemo(() => {
    if (!snapshot) return ['exec', 'main']
    const set = new Set<string>(['exec', 'main'])
    for (const sq of snapshot.squads) set.add(sq.channel)
    for (const p of snapshot.posts) set.add(p.channel)
    return [...set]
  }, [snapshot])

  const filteredPosts = useMemo(() => {
    if (!snapshot) return []
    const q = boardSearch.trim().toLowerCase()
    return snapshot.posts.filter((p) => {
      if (selectedChannel !== 'all' && p.channel !== selectedChannel) return false
      if (!q) return true
      return (
        p.text.toLowerCase().includes(q) ||
        p.author.toLowerCase().includes(q) ||
        p.channel.toLowerCase().includes(q)
      )
    })
  }, [snapshot, selectedChannel, boardSearch])

  const screenshots = useMemo(() => {
    if (!snapshot) return []
    return snapshot.posts
      .filter((p) => Boolean(p.screenshotPath))
      .map((p) => ({
        seq: p.seq,
        author: p.author,
        channel: p.channel,
        path: p.screenshotPath!,
        caption: p.screenshotCaption,
        url: swarmApi.screenshotFileUrl(snapshot.id, p.screenshotPath!),
      }))
  }, [snapshot])

  const noiseReductionPct = useMemo(() => {
    if (!snapshot || snapshot.posts.length === 0 || selectedChannel === 'all') return null
    const hidden = snapshot.posts.length - filteredPosts.length
    return Math.round((hidden / snapshot.posts.length) * 100)
  }, [snapshot, selectedChannel, filteredPosts.length])

  const statusCounts = useMemo(() => {
    const counts = { working: 0, waiting: 0, hibernated: 0, awaiting: 0, pausedQuota: 0 }
    if (!snapshot) return counts
    for (const m of snapshot.members) {
      if (m.state === 'working') counts.working += 1
      else if (m.state === 'waiting') counts.waiting += 1
      else if (m.state === 'hibernated') counts.hibernated += 1
      else if (m.state === 'awaiting') counts.awaiting += 1
      else if (m.state === 'paused_quota') counts.pausedQuota += 1
    }
    return counts
  }, [snapshot])

  // Group members by Squad for the Left Model Inspector Rail
  const groupedRoster = useMemo(() => {
    if (!snapshot) return []
    const groups: Array<{ id: string; title: string; badge?: string; members: SwarmMember[] }> = []
    const rootMembers = snapshot.members.filter((m) => !m.squadId)
    if (rootMembers.length > 0) {
      groups.push({ id: '__root__', title: '总指挥 & 直属', members: rootMembers })
    }
    for (const sq of snapshot.squads) {
      const members = snapshot.members.filter((m) => m.squadId === sq.id)
      if (members.length > 0) {
        groups.push({ id: sq.id, title: sq.title, badge: `L${sq.depth}`, members })
      }
    }
    return groups
  }, [snapshot])

  const selectedMember =
    snapshot && selectedMemberName ? snapshot.members.find((m) => m.name === selectedMemberName) ?? null : null
  const drawerMember =
    snapshot && drawerMemberName ? snapshot.members.find((m) => m.name === drawerMemberName) ?? null : null
  const switchModalMember =
    snapshot && switchModalMemberName ? snapshot.members.find((m) => m.name === switchModalMemberName) ?? null : null

  useEffect(() => {
    onFocusChange?.({ swarmId: selectedSwarmId, memberName: selectedMemberName, tab: activeTab })
  }, [onFocusChange, selectedSwarmId, selectedMemberName, activeTab])

  const openMemberInspection = (memberName: string, fromGraph = false) => {
    setSelectedMemberName(memberName)
    setReturnToGraph(fromGraph || activeTab === 'graph')
    setDrawerMemberName(null)
    setActiveTab('live')
  }

  const handleStartSwarm = async () => {
    if (!newTask.trim()) return
    setStartingSwarm(true)
    try {
      const res = await swarmApi.startSwarm({
        title: newTitle.trim() || undefined,
        task: newTask.trim(),
        workspacePath: newWorkspace.trim() || '.',
        rootSessionId: sessionId ?? null,
        dispatchCoordinator: Boolean(catalog?.routingPolicy?.coordinatorTarget),
      })
      setShowNewModal(false)
      setNewTitle('')
      setNewTask('')
      await refreshSwarmList()
      setSelectedSwarmId(res.swarm.id)
      setSnapshot(res.swarm)
      setActiveTab(isMainStage ? 'live' : 'graph')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setStartingSwarm(false)
    }
  }

  const handlePost = async () => {
    if (!snapshot || !composerText.trim()) return
    setPosting(true)
    try {
      const targetChan = selectedChannel !== 'all' ? selectedChannel : composerChannel
      await swarmApi.postMessage(snapshot.id, composerText.trim(), targetChan)
      setComposerText('')
      await refreshSnapshot(snapshot.id)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setPosting(false)
    }
  }

  const handleOpenMemory = async (scopeKey = 'global') => {
    if (!snapshot) return
    setMemoryScope(scopeKey)
    setShowMemoryModal(true)
    try {
      const content =
        scopeKey === 'global'
          ? await swarmApi.readMemory(snapshot.id, 'global')
          : await swarmApi.readMemory(snapshot.id, 'squad', scopeKey)
      setMemoryContent(content)
    } catch {
      setMemoryContent('')
    }
  }

  const handleSaveMemory = async () => {
    if (!snapshot) return
    setSavingMemory(true)
    try {
      if (memoryScope === 'global') {
        await swarmApi.writeMemory(snapshot.id, 'global', memoryContent)
      } else {
        await swarmApi.writeMemory(snapshot.id, 'squad', memoryContent, memoryScope)
      }
      await refreshSnapshot(snapshot.id)
      setShowMemoryModal(false)
    } finally {
      setSavingMemory(false)
    }
  }

  const handleTriggerRetro = async (squadId?: string) => {
    if (!snapshot) return
    await swarmApi.triggerRetro(snapshot.id, squadId)
    await refreshSnapshot(snapshot.id)
    setSelectedChannel(squadId ? `squad-${squadId}` : 'exec')
    setActiveTab('board')
  }

  const handleRespawn = async (memberName: string) => {
    if (!snapshot) return
    await swarmApi.respawnMember(snapshot.id, memberName, '保持当前成果，按新档位保鲜重启继续推进。', true)
    await refreshSnapshot(snapshot.id)
  }

  const handleKill = async (memberName: string) => {
    if (!snapshot) return
    await swarmApi.killMember(snapshot.id, memberName)
    await refreshSnapshot(snapshot.id)
  }

  const handleStopSwarm = async () => {
    if (!snapshot) return
    await swarmApi.stopSwarm(snapshot.id)
    await refreshSnapshot(snapshot.id)
    await refreshSwarmList()
  }

  return (
    <div className="dsh-swarm-root" data-mode={effectiveMode} data-testid="dsh-swarm-dashboard">
      {/* Top Sticky Bar */}
      <div className="dsh-swarm-header">
        <div className="dsh-swarm-brand">
          {onBackToChat && (
            <button
              type="button"
              className="dsh-swarm-btn dsh-swarm-btn-sm"
              onClick={onBackToChat}
              title="返回 DeepSeek Harness 对话视图"
            >
              ← 对话
            </button>
          )}
          <span className="dsh-swarm-brand-icon" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
              <polygon points="12 2 21 7 21 17 12 22 3 17 3 7 12 2" />
              <circle cx="12" cy="12" r="3" />
            </svg>
          </span>
          {swarms.length > 0 ? (
            <select
              className="dsh-swarm-select"
              value={selectedSwarmId ?? ''}
              onChange={(e) => setSelectedSwarmId(e.target.value)}
              aria-label="选择蜂群会话"
            >
              {swarms.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title} ({s.memberCount}人)
                </option>
              ))}
            </select>
          ) : (
            <strong style={{ fontSize: 13.5 }}>DSH Swarm 蜂群调度台</strong>
          )}
          {snapshot && (
            <span
              className="dsh-swarm-pill"
              data-tone={snapshot.status === 'active' ? 'emerald' : snapshot.status === 'completed' ? 'accent' : 'amber'}
            >
              <span className={`dsh-swarm-dot ${snapshot.status === 'active' ? 'dsh-swarm-dot-pulse' : ''}`} />
              {snapshot.status === 'active' ? '运行中' : snapshot.status === 'completed' ? '已完成' : '已停止'}
            </span>
          )}
        </div>

        <div className="dsh-swarm-header-actions">
          <button type="button" className="dsh-swarm-btn dsh-swarm-btn-primary dsh-swarm-btn-sm" onClick={() => setShowNewModal(true)}>
            + 新建蜂群
          </button>
          {snapshot && (
            <button type="button" className="dsh-swarm-btn dsh-swarm-btn-sm" onClick={() => void handleOpenMemory('global')}>
              记忆库
            </button>
          )}
          {snapshot && snapshot.status === 'active' && (
            <button type="button" className="dsh-swarm-btn dsh-swarm-btn-danger dsh-swarm-btn-sm" onClick={() => void handleStopSwarm()}>
              停止
            </button>
          )}
          {!isMainStage && onOpenMainWorkbench && (
            <button
              type="button"
              className="dsh-swarm-btn dsh-swarm-btn-sm"
              onClick={onOpenMainWorkbench}
              title="在 DeepSeek Harness 主页面展开完整多蜂群流式透视台"
            >
              ⤢ 主页展开
            </button>
          )}
          {!standalone && !onOpenMainWorkbench && !isMainStage && (
            <a
              href="/api/dsh-swarm/preview"
              target="_blank"
              rel="noreferrer"
              className="dsh-swarm-btn dsh-swarm-btn-sm"
              style={{ textDecoration: 'none' }}
              title="在新标签页全屏打开 Swarm 看板"
            >
              ↗ 全屏
            </a>
          )}
        </div>
      </div>

      {/* Compact Live Status Strip */}
      {snapshot && (
        <div className="dsh-swarm-status-strip">
          <span className="dsh-swarm-pill" data-tone="emerald">
            <span className={`dsh-swarm-dot ${statusCounts.working > 0 ? 'dsh-swarm-dot-pulse' : ''}`} />
            执行 {statusCounts.working}
          </span>
          <span className="dsh-swarm-pill" data-tone="amber">
            待命 {statusCounts.waiting}
          </span>
          <span className="dsh-swarm-pill" data-tone="violet">
            0-RAM 休眠 {statusCounts.hibernated}
          </span>
          {statusCounts.awaiting > 0 && (
            <button
              type="button"
              className="dsh-swarm-pill"
              data-tone="amber"
              style={{ cursor: 'pointer' }}
              onClick={() => {
                const target = snapshot.members.find((m) => m.state === 'awaiting')
                if (target) openMemberInspection(target.name)
              }}
            >
              ⚠ 待审批 {statusCounts.awaiting} →
            </button>
          )}
          {statusCounts.pausedQuota > 0 && (
            <button
              type="button"
              className="dsh-swarm-pill"
              data-tone="rose"
              style={{ cursor: 'pointer' }}
              onClick={() => {
                const target = snapshot.members.find((m) => m.state === 'paused_quota')
                if (target) openMemberInspection(target.name)
              }}
            >
              ⚡ 限流暂停 {statusCounts.pausedQuota} →
            </button>
          )}
          <span className="dsh-swarm-mono" style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--sw-text-muted)' }}>
            节省 {snapshot.telemetry.savingsPercent.toFixed(1)}% · ${snapshot.telemetry.estimatedCostUsd.toFixed(4)}
          </span>
        </div>
      )}

      {error && (
        <div
          style={{
            padding: '7px 14px',
            background: 'rgba(244,63,94,0.14)',
            borderBottom: '1px solid rgba(244,63,94,0.35)',
            color: '#fda4af',
            fontSize: 12,
            display: 'flex',
            justifyContent: 'space-between',
          }}
        >
          <span>{error}</span>
          <button type="button" className="dsh-swarm-btn dsh-swarm-btn-sm" onClick={() => setError(null)}>
            关闭
          </button>
        </div>
      )}

      {/* Main Split-Pane Workbench Shell: Left Multi-Swarm & Model Rail + Right Interactive Stage */}
      <div className="dsh-swarm-workbench">
        {isMainStage && (
          <aside className="dsh-swarm-rail" data-testid="dsh-swarm-workbench-rail">
            {/* Section 1: Different Swarms Switcher */}
            <div className="dsh-swarm-rail-section">
              <div className="dsh-swarm-rail-title">
                <span>蜂群列表 ({swarms.length})</span>
                <button
                  type="button"
                  className="dsh-swarm-rail-mini-btn"
                  onClick={() => setShowNewModal(true)}
                  title="新建蜂群任务"
                >
                  +
                </button>
              </div>
              {swarms.length === 0 ? (
                <div className="dsh-swarm-rail-empty">暂无蜂群</div>
              ) : (
                <div className="dsh-swarm-rail-list">
                  {swarms.map((s) => {
                    const isSelected = s.id === selectedSwarmId
                    return (
                      <button
                        key={s.id}
                        type="button"
                        className="dsh-swarm-rail-swarm"
                        data-active={isSelected}
                        onClick={() => {
                          setSelectedSwarmId(s.id)
                          if (activeTab === 'pilots') setActiveTab('live')
                        }}
                      >
                        <div className="dsh-swarm-rail-swarm-top">
                          <span
                            className={`dsh-swarm-dot ${s.status === 'active' && s.activeCount > 0 ? 'dsh-swarm-dot-pulse' : ''}`}
                            style={{
                              color: s.status === 'active' ? '#34d399' : s.status === 'completed' ? '#60a5fa' : '#94a3b8',
                            }}
                          />
                          <span className="dsh-swarm-rail-swarm-name">{s.title}</span>
                        </div>
                        <div className="dsh-swarm-rail-swarm-sub">
                          <span>{s.memberCount} 模型 · {s.squadCount} 组</span>
                          <span>${s.estimatedCostUsd.toFixed(3)}</span>
                        </div>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>

            {/* Section 2: Models & Agents inside Selected Swarm */}
            {snapshot && (
              <div className="dsh-swarm-rail-section dsh-swarm-rail-models">
                <div className="dsh-swarm-rail-title">
                  <span>模型与任务执行 ({snapshot.members.length})</span>
                </div>
                <div className="dsh-swarm-rail-scroll">
                  {groupedRoster.map((grp) => (
                    <div key={grp.id} className="dsh-swarm-rail-group">
                      <div className="dsh-swarm-rail-group-head">
                        <span>{grp.title}</span>
                        {grp.badge && <span className="dsh-swarm-rail-group-badge">{grp.badge}</span>}
                      </div>
                      {grp.members.map((m) => {
                        const isSel = activeTab === 'live' && selectedMemberName === m.name
                        const liveAct = streamActivityMap[`${snapshot.id}:${m.name}`] ?? m.liveActivity
                        const dotColor =
                          m.state === 'working'
                            ? '#34d399'
                            : m.state === 'awaiting'
                              ? '#fbbf24'
                              : m.state === 'paused_quota' || m.state === 'error'
                                ? '#fb7185'
                                : m.state === 'hibernated'
                                  ? '#a78bfa'
                                  : '#60a5fa'
                        return (
                          <button
                            key={m.name}
                            type="button"
                            className="dsh-swarm-rail-member"
                            data-active={isSel}
                            data-testid={`dsh-swarm-rail-member-${m.name}`}
                            onClick={() => {
                              setSelectedMemberName(m.name)
                              setActiveTab('live')
                            }}
                          >
                            <div className="dsh-swarm-rail-member-top">
                              <span
                                className={`dsh-swarm-dot ${m.state === 'working' || m.state === 'awaiting' || Boolean(liveAct) ? 'dsh-swarm-dot-pulse' : ''}`}
                                style={{ color: dotColor }}
                              />
                              <strong className="dsh-swarm-rail-member-name">@{m.name}</strong>
                              <span className="dsh-swarm-rail-member-turns">{m.turns}轮</span>
                            </div>
                            <div className="dsh-swarm-rail-member-model">
                              {m.modelLabel}
                              {m.effort ? ` · ${m.effort}` : ''}
                            </div>
                            {liveAct ? (
                              <div className="dsh-swarm-rail-member-activity">✦ {liveAct}</div>
                            ) : m.pendingApproval ? (
                              <div className="dsh-swarm-rail-member-activity" style={{ color: '#fcd34d' }}>
                                ⚠ 待审批: {m.pendingApproval.toolName}
                              </div>
                            ) : m.state === 'paused_quota' ? (
                              <div className="dsh-swarm-rail-member-activity" style={{ color: '#fda4af' }}>
                                ⚡ 429 额度限流
                              </div>
                            ) : null}
                          </button>
                        )
                      })}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </aside>
        )}

        {/* Right Main Content Column */}
        <div className="dsh-swarm-main-col">
          {/* 6-Tab Bar (in sidebar mode, surface Orbital Graph first for instant click-to-session navigation!) */}
          <div className="dsh-swarm-tabs" role="tablist">
            {!isMainStage && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'graph'}
                data-active={activeTab === 'graph'}
                className="dsh-swarm-tab"
                onClick={() => setActiveTab('graph')}
              >
                ✦ 星轨图谱
                {snapshot && <span className="dsh-swarm-tab-badge">{snapshot.members.length}</span>}
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'live'}
              data-active={activeTab === 'live'}
              className="dsh-swarm-tab"
              onClick={() => setActiveTab('live')}
            >
              {isMainStage ? '✦ 实时透视' : '执行会话'}
              {snapshot && selectedMember && (
                <span className="dsh-swarm-tab-badge">@{selectedMember.name}</span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'overview'}
              data-active={activeTab === 'overview'}
              className="dsh-swarm-tab"
              onClick={() => setActiveTab('overview')}
            >
              总览
              {snapshot && <span className="dsh-swarm-tab-badge">{snapshot.squads.length}组</span>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'board'}
              data-active={activeTab === 'board'}
              className="dsh-swarm-tab"
              onClick={() => setActiveTab('board')}
            >
              消息板
              {snapshot && <span className="dsh-swarm-tab-badge">{snapshot.posts.length}</span>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'members'}
              data-active={activeTab === 'members'}
              className="dsh-swarm-tab"
              onClick={() => setActiveTab('members')}
            >
              成员
              {snapshot && (
                <span className="dsh-swarm-tab-badge">
                  {statusCounts.working}/{snapshot.members.length}
                </span>
              )}
            </button>
            {isMainStage && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'graph'}
                data-active={activeTab === 'graph'}
                className="dsh-swarm-tab"
                onClick={() => setActiveTab('graph')}
              >
                协作图谱
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'pilots'}
              data-active={activeTab === 'pilots'}
              className="dsh-swarm-tab"
              onClick={() => setActiveTab('pilots')}
            >
              接入与额度
              {catalog && <span className="dsh-swarm-tab-badge">{catalog.models.length}</span>}
            </button>
          </div>

          {/* TAB 6: PILOTS & PROVIDERS */}
          {activeTab === 'pilots' ? (
            <div className="dsh-swarm-stage">
              <PilotsConfigPanel catalog={catalog} onRefreshCatalog={refreshCatalog} />
            </div>
          ) : loading ? (
            <div className="dsh-swarm-empty">正在加载 Swarm 状态...</div>
          ) : !snapshot ? (
            <div className="dsh-swarm-empty">
              <div style={{ fontSize: 16, fontWeight: 600, color: 'var(--sw-text)' }}>尚无活跃的跨厂商多 Agent 蜂群</div>
              <div style={{ maxWidth: 440, fontSize: 12.5 }}>
                你可以在 DeepSeek Harness 对话框直接输入 <code>/swarm &lt;任务目标&gt;</code>，或点击下方按钮立即启动一个多厂商蜂群集群；也可先进入「接入与额度」配置 Antigravity、Claude Code、Codex 与各厂商 Coding Plan。
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                <button type="button" className="dsh-swarm-btn dsh-swarm-btn-primary" onClick={() => setShowNewModal(true)}>
                  + 新建蜂群任务
                </button>
                <button type="button" className="dsh-swarm-btn" onClick={() => setActiveTab('pilots')}>
                  配置接入与额度
                </button>
              </div>
            </div>
          ) : activeTab === 'live' ? (
            /* TAB 1: LIVE MODEL EXECUTION STREAM & CHAIN OF THOUGHT */
            <div className="dsh-swarm-stage-flush">
              {/* Compact model selector pills when rail is hidden (sidebar / narrow viewport) */}
              <div className="dsh-swarm-mobile-model-bar">
                {snapshot.members.map((m) => (
                  <button
                    key={m.name}
                    type="button"
                    className="dsh-swarm-channel-chip"
                    data-active={selectedMemberName === m.name}
                    onClick={() => setSelectedMemberName(m.name)}
                  >
                    @{m.name} · {m.modelLabel}
                  </button>
                ))}
              </div>
              {selectedMember ? (
                <ModelExecutionStream
                  swarmId={snapshot.id}
                  member={{
                    ...selectedMember,
                    liveActivity: streamActivityMap[`${snapshot.id}:${selectedMember.name}`] ?? selectedMember.liveActivity,
                  }}
                  liveEvents={liveTranscripts}
                  onBackToGraph={
                    returnToGraph || !isMainStage
                      ? () => {
                          setReturnToGraph(false)
                          setActiveTab('graph')
                        }
                      : undefined
                  }
                  onOpenSwitchModal={() => setSwitchModalMemberName(selectedMember.name)}
                  onRespawn={() => void handleRespawn(selectedMember.name)}
                  onJumpToChannel={(ch) => {
                    setSelectedChannel(ch)
                    setActiveTab('board')
                  }}
                  onRefreshSnapshot={() => refreshSnapshot(snapshot.id)}
                />
              ) : (
                <div className="dsh-swarm-empty">请从左侧选择任意模型或成员查看流式输出与思维链。</div>
              )}
            </div>
          ) : activeTab === 'overview' ? (
            /* TAB 2: OVERVIEW */
            <div className="dsh-swarm-stage">
              <div className="dsh-swarm-hero">
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
                  <h2>{snapshot.plan?.goal.title || snapshot.title}</h2>
                  <span className="dsh-swarm-mono" style={{ fontSize: 11, color: 'var(--sw-accent)' }}>
                    {snapshot.id} · {snapshot.workspacePath}
                  </span>
                </div>
                <p>{snapshot.plan?.goal.line || snapshot.task}</p>
              </div>

              <div className="dsh-swarm-bento">
                <div className="dsh-swarm-kpi">
                  <span className="dsh-swarm-kpi-label">总 Token & 缓存命中</span>
                  <span className="dsh-swarm-kpi-value">
                    {formatTokens(snapshot.telemetry.totalInputTokens + snapshot.telemetry.totalOutputTokens)}
                  </span>
                  <span className="dsh-swarm-kpi-sub">
                    Prompt 缓存命中 {snapshot.telemetry.cacheHitRate.toFixed(1)}% · 回合 {snapshot.telemetry.totalTurns}
                  </span>
                </div>

                <div className="dsh-swarm-kpi">
                  <span className="dsh-swarm-kpi-label">预估成本 & 帕累托省钱</span>
                  <span className="dsh-swarm-kpi-value" style={{ color: 'var(--sw-emerald)' }}>
                    ${snapshot.telemetry.estimatedCostUsd.toFixed(4)}
                  </span>
                  <span className="dsh-swarm-kpi-sub">
                    对比全旗舰基线节省 {snapshot.telemetry.savingsPercent.toFixed(1)}% (基线 ${snapshot.telemetry.allFlagshipBaselineUsd.toFixed(4)})
                  </span>
                </div>

                <div className="dsh-swarm-kpi">
                  <span className="dsh-swarm-kpi-label">0-Token / 0-RAM 弹性调度</span>
                  <span className="dsh-swarm-kpi-value">
                    {snapshot.telemetry.hibernatedCount} 休眠 / {snapshot.telemetry.activeSubprocesses} 进程
                  </span>
                  <span className="dsh-swarm-kpi-sub">
                    唤醒 {snapshot.telemetry.totalWakes} 次 · 升档 {snapshot.telemetry.escalations} · 熔断换路 {snapshot.telemetry.failovers ?? 0}
                  </span>
                </div>

                <div className="dsh-swarm-kpi">
                  <span className="dsh-swarm-kpi-label">智能路由引擎</span>
                  <span className="dsh-swarm-kpi-value">
                    {snapshot.routerStatus.healthy ? 'Local 4B' : 'Pareto EMA'}
                  </span>
                  <span className="dsh-swarm-kpi-sub">
                    决策 {snapshot.telemetry.routerCalls} 次 · 4B 命中 {snapshot.telemetry.local4bHits} · 延迟{' '}
                    {snapshot.telemetry.avgRouterLatencyMs != null ? `${snapshot.telemetry.avgRouterLatencyMs}ms` : '本地毫秒级'}
                  </span>
                </div>
              </div>

              <div className="dsh-swarm-grid-2">
                <div className="dsh-swarm-card">
                  <div className="dsh-swarm-card-title">
                    <span>分形自治小组 ({snapshot.squads.length})</span>
                    <button type="button" className="dsh-swarm-btn dsh-swarm-btn-sm" onClick={() => setActiveTab('graph')}>
                      星轨视图 →
                    </button>
                  </div>
                  {snapshot.squads.length === 0 ? (
                    <div style={{ fontSize: 12, color: '#94a0b8' }}>尚未组建独立小组（当前由总指挥直接调度成员）。</div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      {snapshot.squads.map((sq) => {
                        const sqMembers = snapshot.members.filter((m) => m.squadId === sq.id)
                        return (
                          <div key={sq.id} className="dsh-swarm-squad-card" style={{ marginLeft: (sq.depth - 1) * 14 }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                              <strong>
                                {sq.depth > 1 ? '↳ ' : ''}
                                {sq.title}
                              </strong>
                              <span className="dsh-swarm-pill" data-tone="cyan">
                                L{sq.depth} · #{sq.channel}
                              </span>
                            </div>
                            <div style={{ fontSize: 12, color: '#94a0b8' }}>{sq.goal}</div>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11.5, color: '#cbd5e1', flexWrap: 'wrap', gap: 6 }}>
                              <span>主管 @{sq.leadName} · 成员 {sqMembers.length} 人</span>
                              <div style={{ display: 'flex', gap: 5 }}>
                                <button
                                  type="button"
                                  className="dsh-swarm-btn dsh-swarm-btn-sm"
                                  onClick={() => openMemberInspection(sq.leadName)}
                                >
                                  看思维链
                                </button>
                                <button
                                  type="button"
                                  className="dsh-swarm-btn dsh-swarm-btn-sm"
                                  onClick={() => {
                                    setSelectedChannel(sq.channel)
                                    setActiveTab('board')
                                  }}
                                >
                                  看频道
                                </button>
                                <button
                                  type="button"
                                  className="dsh-swarm-btn dsh-swarm-btn-sm"
                                  onClick={() => void handleOpenMemory(sq.id)}
                                >
                                  L1 记忆
                                </button>
                                <button
                                  type="button"
                                  className="dsh-swarm-btn dsh-swarm-btn-sm"
                                  onClick={() => void handleTriggerRetro(sq.id)}
                                >
                                  复盘
                                </button>
                              </div>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>

                <div className="dsh-swarm-card">
                  <div className="dsh-swarm-card-title">
                    <span>执行计划与并行主线</span>
                    {snapshot.plan && (
                      <span className="dsh-swarm-pill" data-tone="emerald">
                        {snapshot.plan.tasks.filter((t) => t.status === 'done').length}/{snapshot.plan.tasks.length} 完成
                      </span>
                    )}
                  </div>
                  {!snapshot.plan || snapshot.plan.tasks.length === 0 ? (
                    <div style={{ fontSize: 12, color: '#94a0b8' }}>
                      总指挥调用 <code>swarm_control(action="plan")</code> 后，任务清单与推进主线将在此实时同步。
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                      {snapshot.plan.tasks.map((t) => (
                        <div
                          key={t.id}
                          className="dsh-swarm-task-row"
                          style={{ cursor: 'pointer' }}
                          onClick={() => openMemberInspection(t.owner)}
                          title={`点击查看 @${t.owner} 的实时推理与输出细节`}
                        >
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                            <span style={{ fontWeight: 600, fontSize: 12.5 }}>{t.title}</span>
                            <span style={{ fontSize: 11, color: '#94a0b8' }}>负责人：@{t.owner} · 点击查看执行流 →</span>
                          </div>
                          <span
                            className="dsh-swarm-pill"
                            data-tone={
                              t.status === 'done'
                                ? 'emerald'
                                : t.status === 'in_progress'
                                  ? 'accent'
                                  : t.status === 'blocked'
                                    ? 'rose'
                                    : 'amber'
                            }
                          >
                            {t.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Screenshot Gallery on Overview */}
              {screenshots.length > 0 && (
                <div className="dsh-swarm-card">
                  <div className="dsh-swarm-card-title">
                    <span>实屏验收截图画廊 ({screenshots.length})</span>
                    <span style={{ fontSize: 11, color: '#64748b' }}>点击缩略图全屏放大</span>
                  </div>
                  <div className="dsh-swarm-shot-grid">
                    {screenshots.map((s) => (
                      <button
                        key={`${s.seq}-${s.path}`}
                        type="button"
                        className="dsh-swarm-shot-card"
                        onClick={() => setLightboxShot({ url: s.url, path: s.path, caption: s.caption })}
                      >
                        <img src={s.url} alt={s.caption || s.path} className="dsh-swarm-shot-img" />
                        <div className="dsh-swarm-shot-meta">
                          <strong>#{s.seq} @{s.author}</strong>
                          <span>{s.caption || s.path}</span>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : activeTab === 'board' ? (
            /* TAB 3: CHANNEL-ISOLATED BOARD */
            <div className="dsh-swarm-stage-flush">
              <div className="dsh-swarm-channel-bar">
                <button
                  type="button"
                  className="dsh-swarm-channel-chip"
                  data-active={selectedChannel === 'all'}
                  onClick={() => setSelectedChannel('all')}
                >
                  全部频道 ({snapshot.posts.length})
                </button>
                {channels.map((ch) => {
                  const count = snapshot.posts.filter((p) => p.channel === ch).length
                  return (
                    <button
                      key={ch}
                      type="button"
                      className="dsh-swarm-channel-chip"
                      data-active={selectedChannel === ch}
                      onClick={() => {
                        setSelectedChannel(ch)
                        setComposerChannel(ch)
                      }}
                    >
                      #{ch} <span style={{ opacity: 0.7 }}>({count})</span>
                    </button>
                  )
                })}
                <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
                  {noiseReductionPct !== null && (
                    <span className="dsh-swarm-pill" data-tone="emerald" title="频道防火墙为你过滤掉的跨组噪音占比">
                      防噪过滤 -{noiseReductionPct}%
                    </span>
                  )}
                  <input
                    className="dsh-swarm-input"
                    style={{ width: 165, padding: '4px 8px', fontSize: 11.5 }}
                    placeholder="搜索帖子 / @成员..."
                    value={boardSearch}
                    onChange={(e) => setBoardSearch(e.target.value)}
                  />
                </div>
              </div>

              <div className="dsh-swarm-feed">
                {filteredPosts.length === 0 ? (
                  <div className="dsh-swarm-empty">当前频道暂无消息。</div>
                ) : (
                  filteredPosts.map((post) => {
                    const highlightTag = post.tags.includes('retro-required')
                      ? 'retro-required'
                      : post.tags.includes('done')
                        ? 'done'
                        : undefined
                    const shotUrl = post.screenshotPath ? swarmApi.screenshotFileUrl(snapshot.id, post.screenshotPath) : null
                    const isMemberAuthor = snapshot.members.some((m) => m.name === post.author)
                    return (
                      <div key={post.seq} className="dsh-swarm-post" data-tag={highlightTag}>
                        <div className="dsh-swarm-post-head">
                          <div className="dsh-swarm-post-author">
                            <span className="dsh-swarm-mono" style={{ color: '#64748b' }}>
                              #{post.seq}
                            </span>
                            {isMemberAuthor ? (
                              <button
                                type="button"
                                style={{
                                  background: 'none',
                                  border: 'none',
                                  padding: 0,
                                  color: '#93c5fd',
                                  fontWeight: 600,
                                  cursor: 'pointer',
                                  fontSize: 'inherit',
                                }}
                                onClick={() => openMemberInspection(post.author)}
                                title={`点击查看 @${post.author} 的思维链与流式细节`}
                              >
                                @{post.author}
                              </button>
                            ) : (
                              <span style={{ color: post.author === 'human' ? '#fbbf24' : '#93c5fd' }}>@{post.author}</span>
                            )}
                            <span className="dsh-swarm-pill" data-tone="cyan">
                              #{post.channel}
                            </span>
                          </div>
                          <div className="dsh-swarm-post-meta">
                            <span>{new Date(post.createdAt).toLocaleTimeString()}</span>
                          </div>
                        </div>
                        <MathMarkdown text={post.text} />
                        {post.screenshotPath && shotUrl && (
                          <button
                            type="button"
                            className="dsh-swarm-post-shot"
                            onClick={() => setLightboxShot({ url: shotUrl, path: post.screenshotPath!, caption: post.screenshotCaption })}
                          >
                            <img src={shotUrl} alt={post.screenshotCaption || post.screenshotPath} className="dsh-swarm-post-shot-thumb" />
                            <div style={{ textAlign: 'left' }}>
                              <div style={{ fontWeight: 600, color: '#a5f3fc' }}>
                                📷 {post.screenshotCaption || '实屏验收截图'}
                              </div>
                              <div className="dsh-swarm-mono" style={{ fontSize: 10.5, color: '#94a0b8' }}>
                                {post.screenshotPath}（点击全屏预览）
                              </div>
                            </div>
                          </button>
                        )}
                      </div>
                    )
                  })
                )}
              </div>

              <div className="dsh-swarm-composer">
                <select
                  className="dsh-swarm-select"
                  style={{ width: 'auto', minWidth: 118, maxWidth: 155, flexShrink: 0, whiteSpace: 'nowrap' }}
                  value={selectedChannel !== 'all' ? selectedChannel : composerChannel}
                  onChange={(e) => {
                    setComposerChannel(e.target.value)
                    if (selectedChannel !== 'all') setSelectedChannel(e.target.value)
                  }}
                >
                  {channels.map((c) => (
                    <option key={c} value={c}>
                      #{c}
                    </option>
                  ))}
                </select>
                <input
                  className="dsh-swarm-input"
                  placeholder="以人类观察员身份发帖，例如 @coordinator 或 @lead-engine 请先跑集成测试..."
                  value={composerText}
                  onChange={(e) => setComposerText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      void handlePost()
                    }
                  }}
                />
                <button
                  type="button"
                  className="dsh-swarm-btn dsh-swarm-btn-primary"
                  disabled={posting || !composerText.trim()}
                  onClick={() => void handlePost()}
                >
                  {posting ? '发送中...' : '发送'}
                </button>
              </div>
            </div>
          ) : activeTab === 'members' ? (
            /* TAB 4: MEMBERS & WORKTREES & LIVE TRANSCRIPT & AI ROUTE SWITCH */
            <div className="dsh-swarm-stage">
              {snapshot.members.map((m) => {
                const routeBadge = formatRouteBadge(m.lastRoute)
                return (
                  <div key={m.name} className="dsh-swarm-member-card">
                    <div className="dsh-swarm-member-head">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 13.5 }}>@{m.name}</strong>
                        <span className="dsh-swarm-pill" data-tone={m.role === 'coordinator' ? 'accent' : m.role === 'squad_lead' ? 'cyan' : 'amber'}>
                          {roleLabel(m.role)}
                        </span>
                        <span className="dsh-swarm-pill" data-tone={stateTone(m.state)}>
                          <span className={`dsh-swarm-dot ${m.state === 'working' || m.state === 'awaiting' ? 'dsh-swarm-dot-pulse' : ''}`} />
                          {stateLabel(m.state)}
                        </span>
                        {routeBadge && (
                          <span className="dsh-swarm-pill" data-tone="accent" title={m.lastRoute?.reason}>
                            {routeBadge}
                          </span>
                        )}
                        {m.pendingWake && (
                          <span className="dsh-swarm-pill" data-tone="amber">
                            待唤醒合批
                          </span>
                        )}
                        {m.consecutiveRejects > 0 && (
                          <span className="dsh-swarm-pill" data-tone="rose">
                            连驳 {m.consecutiveRejects} 次
                          </span>
                        )}
                      </div>
                      <div className="dsh-swarm-mono" style={{ fontSize: 11.5, color: '#94a0b8' }}>
                        {formatTokens(m.inputTokens + m.outputTokens)} tok · ${m.estimatedCostUsd.toFixed(4)} · {m.turns} 轮
                      </div>
                    </div>

                    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 11.5, color: '#94a0b8' }}>
                      <span>
                        驱动：<strong style={{ color: '#e2e8f0' }}>{m.backend}</strong> / {m.modelLabel}
                        {m.effort ? ` (${m.effort})` : ''}
                      </span>
                      <span>频道：{m.channels.map((c) => `#${c}`).join(', ')}</span>
                      <span>
                        工作区：<code style={{ color: '#a5f3fc' }}>{m.workspace.branch || m.workspace.mode}</code>
                        {m.workspace.commits > 0 ? ` (+${m.workspace.commits} commits)` : ''}
                        {m.workspace.uncommitted > 0 ? ` · ${m.workspace.uncommitted} 未提交` : ''}
                      </span>
                    </div>

                    {m.pendingApproval && (
                      <div style={{ fontSize: 11.5, color: '#fcd34d', background: 'rgba(245,158,11,0.1)', padding: '6px 9px', borderRadius: 7 }}>
                        ⚠ 挂起审批：<strong>{m.pendingApproval.toolName}</strong> — {m.pendingApproval.summary}
                      </div>
                    )}

                    {m.quotaError && (
                      <div style={{ fontSize: 11.5, color: '#fda4af', background: 'rgba(244,63,94,0.1)', padding: '6px 9px', borderRadius: 7 }}>
                        ⚡ 额度限流：{m.quotaError}
                      </div>
                    )}

                    <div className="dsh-swarm-member-controls">
                      <button
                        type="button"
                        className="dsh-swarm-btn dsh-swarm-btn-sm dsh-swarm-btn-primary"
                        onClick={() => openMemberInspection(m.name)}
                      >
                        ✦ 思维链与流式细节 {m.pendingApproval ? '(需审批)' : ''}
                      </button>
                      {m.role !== 'coordinator' && m.state !== 'killed' && (
                        <>
                          <button
                            type="button"
                            className="dsh-swarm-btn dsh-swarm-btn-sm"
                            onClick={() => setSwitchModalMemberName(m.name)}
                          >
                            ⇄ 切换模型 (AI 推荐)
                          </button>
                          <button
                            type="button"
                            className="dsh-swarm-btn dsh-swarm-btn-sm"
                            onClick={() => void handleRespawn(m.name)}
                          >
                            ↻ 升档保鲜重启
                          </button>
                          <button
                            type="button"
                            className="dsh-swarm-btn dsh-swarm-btn-sm dsh-swarm-btn-danger"
                            onClick={() => void handleKill(m.name)}
                          >
                            终止
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            /* TAB 5: ARBITRARY-DEPTH ADAPTIVE ORBITAL GRAPH */
            <OrbitalGraph
              snapshot={snapshot}
              compact={!isMainStage}
              onJumpToChannel={(ch) => {
                setSelectedChannel(ch)
                setActiveTab('board')
              }}
              onInspectMember={(memberName) => openMemberInspection(memberName, true)}
            />
          )}
        </div>
      </div>

      {/* Slide-over Live Member Transcript Drawer (for sidebar mode) */}
      {snapshot && drawerMember && (
        <LiveTranscriptDrawer
          swarmId={snapshot.id}
          member={{
            ...drawerMember,
            liveActivity: streamActivityMap[`${snapshot.id}:${drawerMember.name}`] ?? drawerMember.liveActivity,
          }}
          liveEvents={liveTranscripts}
          onClose={() => setDrawerMemberName(null)}
          onOpenSwitchModal={() => setSwitchModalMemberName(drawerMember.name)}
          onRespawn={() => void handleRespawn(drawerMember.name)}
          onJumpToChannel={(ch) => {
            setSelectedChannel(ch)
            setActiveTab('board')
          }}
          onRefreshSnapshot={() => refreshSnapshot(snapshot.id)}
        />
      )}

      {/* SwitchModelModal with AI Route Advice */}
      {snapshot && switchModalMember && (
        <SwitchModelModal
          swarmId={snapshot.id}
          member={switchModalMember}
          models={catalog?.models ?? []}
          onClose={() => setSwitchModalMemberName(null)}
          onSwitched={() => refreshSnapshot(snapshot.id)}
        />
      )}

      {/* Fullscreen Screenshot Lightbox */}
      {lightboxShot && (
        <div className="dsh-swarm-modal-backdrop" onClick={() => setLightboxShot(null)}>
          <div className="dsh-swarm-modal" style={{ maxWidth: 880 }} onClick={(e) => e.stopPropagation()} data-testid="dsh-swarm-lightbox">
            <div className="dsh-swarm-modal-head">
              <span>📷 {lightboxShot.caption || lightboxShot.path}</span>
              <button type="button" className="dsh-swarm-btn dsh-swarm-btn-sm" onClick={() => setLightboxShot(null)}>
                × 关闭
              </button>
            </div>
            <div className="dsh-swarm-modal-body" style={{ alignItems: 'center' }}>
              <img
                src={lightboxShot.url}
                alt={lightboxShot.caption || lightboxShot.path}
                style={{ maxWidth: '100%', maxHeight: '68vh', borderRadius: 8, border: '1px solid rgba(255,255,255,0.12)' }}
              />
              <div className="dsh-swarm-mono" style={{ fontSize: 11, color: '#94a0b8' }}>
                {lightboxShot.path}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modal: New Swarm */}
      {showNewModal && (
        <div className="dsh-swarm-modal-backdrop" onClick={() => setShowNewModal(false)}>
          <div className="dsh-swarm-modal" onClick={(e) => e.stopPropagation()}>
            <div className="dsh-swarm-modal-head">
              <span>启动跨厂商多 Agent 蜂群</span>
              <button type="button" className="dsh-swarm-btn dsh-swarm-btn-sm" onClick={() => setShowNewModal(false)}>
                ×
              </button>
            </div>
            <div className="dsh-swarm-modal-body">
              <div>
                <label style={{ fontSize: 12, color: '#94a0b8', display: 'block', marginBottom: 4 }}>蜂群标题（可选）</label>
                <input
                  className="dsh-swarm-input"
                  placeholder="例如：支付网关重构 + 全量回归测试"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                />
              </div>
              <div>
                <label style={{ fontSize: 12, color: '#94a0b8', display: 'block', marginBottom: 4 }}>工作区目录</label>
                <input
                  className="dsh-swarm-input"
                  placeholder="项目根目录绝对路径（Git 仓库将自动启用两级 Worktree 隔离）"
                  value={newWorkspace}
                  onChange={(e) => setNewWorkspace(e.target.value)}
                />
              </div>
              <div>
                <label style={{ fontSize: 12, color: '#94a0b8', display: 'block', marginBottom: 4 }}>任务目标</label>
                <textarea
                  className="dsh-swarm-textarea"
                  rows={4}
                  placeholder="清晰描述你要交付的目标、验收标准与约束..."
                  value={newTask}
                  onChange={(e) => setNewTask(e.target.value)}
                />
              </div>
            </div>
            <div className="dsh-swarm-modal-foot">
              <button type="button" className="dsh-swarm-btn" onClick={() => setShowNewModal(false)}>
                取消
              </button>
              <button
                type="button"
                className="dsh-swarm-btn dsh-swarm-btn-primary"
                disabled={startingSwarm || !newTask.trim()}
                onClick={() => void handleStartSwarm()}
              >
                {startingSwarm ? '正在初始化...' : '启动蜂群'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: L0/L1 Memory Viewer & Editor */}
      {showMemoryModal && snapshot && (
        <div className="dsh-swarm-modal-backdrop" onClick={() => setShowMemoryModal(false)}>
          <div className="dsh-swarm-modal" onClick={(e) => e.stopPropagation()}>
            <div className="dsh-swarm-modal-head">
              <span>分层蜂群记忆库 (.swarm-memory)</span>
              <button type="button" className="dsh-swarm-btn dsh-swarm-btn-sm" onClick={() => setShowMemoryModal(false)}>
                ×
              </button>
            </div>
            <div className="dsh-swarm-modal-body">
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className={`dsh-swarm-btn dsh-swarm-btn-sm ${memoryScope === 'global' ? 'dsh-swarm-btn-primary' : ''}`}
                  onClick={() => void handleOpenMemory('global')}
                >
                  L0 全局架构记忆 (global.md)
                </button>
                {snapshot.squads.map((sq) => (
                  <button
                    key={sq.id}
                    type="button"
                    className={`dsh-swarm-btn dsh-swarm-btn-sm ${memoryScope === sq.id ? 'dsh-swarm-btn-primary' : ''}`}
                    onClick={() => void handleOpenMemory(sq.id)}
                  >
                    L1 #{sq.channel}
                  </button>
                ))}
              </div>
              <textarea
                className="dsh-swarm-textarea dsh-swarm-mono"
                rows={12}
                value={memoryContent}
                onChange={(e) => setMemoryContent(e.target.value)}
                placeholder="在此沉淀全局接口契约、踩坑复盘与架构约定（已自动写入 .git/info/exclude，零污染提交记录）..."
              />
            </div>
            <div className="dsh-swarm-modal-foot">
              <button type="button" className="dsh-swarm-btn" onClick={() => setShowMemoryModal(false)}>
                关闭
              </button>
              <button
                type="button"
                className="dsh-swarm-btn dsh-swarm-btn-primary"
                disabled={savingMemory}
                onClick={() => void handleSaveMemory()}
              >
                {savingMemory ? '保存中...' : '保存记忆'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
