/**
 * DSH Client-Side Cordis Plugin Entry (`dsh-plugin-swarm` v0.4.0):
 *
 * Deep native integration into the DeepSeek Harness Web & Desktop page:
 *   1. Left Sidebar Primary Nav (`sidebar.panellist`, id: `'swarm'`) + Full-Page Center Stage (`main`, key: `'swarm'`)
 *      — click "蜂群调度" right in DSH's left sidebar to inspect multiple swarms, click any model, and watch
 *      token-by-token streaming outputs & collapsible Chain-of-Thought directly inside the DSH page!
 *   2. Conversation Header Live Swarm Pill (`conversation.session.header.actions`)
 *      — live indicator of running swarms/models with one-click jump into the main Swarm Workbench.
 *   3. Right-Sidebar Companion Tab (`sidebar.right.pane.tab` + Guide Card)
 *      — keep Swarm docked beside your Coordinator chat, with one-click "⤢ 主页展开" into DSH's main stage.
 *   4. Optional Keyboard Shortcut (`workspace.swarm`: Cmd/Ctrl+Shift+S on Desktop, Cmd/Ctrl+Alt+S on Web).
 */
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { SwarmSummary } from '../shared/types.ts'
import { swarmApi } from './api.ts'
import { SwarmDashboard } from './SwarmDashboard.tsx'
import type { DashboardTab } from './SwarmDashboard.tsx'

export const SWARM_TAB_ID = 'dsh-plugin-swarm'
export const SWARM_TAB_KIND = 'swarm'
export const SWARM_PANEL_ID = 'swarm'

export const name = 'dsh-plugin-swarm'
export const inject = ['slots', 'sidebarRightTabs', 'sidebarRight']

function SwarmHexIcon({ size = 16, className }: { size?: number; className?: string }): ReactNode {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polygon points="12 2 21 7 21 17 12 22 3 17 3 7 12 2" />
      <circle cx="12" cy="12" r="3" />
      <line x1="12" y1="2" x2="12" y2="9" />
      <line x1="21" y1="17" x2="14.6" y2="13.5" />
      <line x1="3" y1="17" x2="9.4" y2="13.5" />
    </svg>
  )
}

/** Direct SVG child for DSH `sidebar.panellist` (avoids inline-box baseline lift). */
function SwarmPanelIcon({ size = 16 }: { size?: number; active?: boolean }): ReactNode {
  return <SwarmHexIcon size={size} />
}

interface SidebarTabRuntimeProps {
  useTabInfo?: () => { tab: { title: string } }
  sessionId?: string
  useSessions?: <T>(selector: (sessions: { byId: Record<string, { cwd?: string }> }) => T) => T
}

interface DshLayoutService {
  selectPanel: (panelId: string | null) => void
}

interface DshClientContext {
  effect: (cb: () => void | (() => void), label?: string) => void
  inject?: (deps: string[], cb: (subCtx: DshClientContext) => void) => void
  layout?: DshLayoutService
  sidebarRightTabs: {
    register: (def: Record<string, unknown>) => () => void
  }
  sidebarRight: {
    commandTarget?: (element: unknown) => unknown
    openTabFromTarget?: (kind: string, target: unknown) => void
  }
  slots: {
    inject: (slotName: string, factory: () => () => void) => () => void
    register: (spec: Record<string, unknown>, component: unknown) => () => void
  }
  shortcuts?: {
    register: (spec: Record<string, unknown>) => () => void
  }
}

export function apply(ctx: DshClientContext): void {
  let liveLayout: DshLayoutService | null = null
  let sharedFocus: { swarmId: string | null; memberName: string | null; tab: DashboardTab } = {
    swarmId: null,
    memberName: null,
    tab: 'live',
  }
  let lastAutoOpenedSwarmId: string | null = null
  let latestPillEl: HTMLElement | null = null

  const openMainWorkbench = () => {
    try {
      liveLayout?.selectPanel(SWARM_PANEL_ID)
    } catch {
      // Fallback safely if main panel is not yet mounted
    }
  }

  const openSideDashboard = (el?: unknown) => {
    try {
      const candidate = el ?? latestPillEl ?? (typeof document !== 'undefined' ? document.activeElement : null)
      const target = ctx.sidebarRight.commandTarget?.(candidate)
      if (target !== undefined && ctx.sidebarRight.openTabFromTarget) {
        ctx.sidebarRight.openTabFromTarget(SWARM_TAB_KIND, target)
        return
      }
    } catch {
      // Fallback safely to main workbench
    }
    openMainWorkbench()
  }

  // Global SSE watcher mounted at plugin root so `/swarm <task>` auto-opens the Swarm Dashboard
  // even when invoked from the Hero / New Session screen before `SwarmHeaderPill` mounts!
  ctx.effect(() => {
    if (typeof window === 'undefined') return
    let alive = true
    let knownIds: Set<string> | null = null
    void swarmApi
      .listSwarms()
      .then((list) => {
        if (alive) knownIds = new Set(list.map((s) => s.id))
      })
      .catch(() => {
        if (alive) knownIds = new Set()
      })
    const unsub = swarmApi.subscribeEvents((ev) => {
      if (!alive || ev.type !== 'swarm.updated') return
      if (knownIds === null) return
      if (
        !knownIds.has(ev.summary.id) &&
        ev.summary.status === 'active' &&
        Date.now() - ev.summary.updatedAt < 15_000 &&
        lastAutoOpenedSwarmId !== ev.summary.id
      ) {
        knownIds.add(ev.summary.id)
        lastAutoOpenedSwarmId = ev.summary.id
        sharedFocus = { swarmId: ev.summary.id, memberName: 'coordinator', tab: 'live' }
        openSideDashboard(latestPillEl)
      }
    })
    return () => {
      alive = false
      unsub()
    }
  }, 'dsh-plugin-swarm: global /swarm auto-open watcher')

  const backToConversation = () => {
    try {
      liveLayout?.selectPanel(null)
    } catch {
      // Ignore
    }
  }

  function SwarmTabTitle(props: SidebarTabRuntimeProps): ReactNode {
    const title = props.useTabInfo?.().tab.title ?? 'Swarm'
    return (
      <>
        <span className="dsh-swarm-tab-chip-icon">
          <SwarmHexIcon size={14} />
        </span>
        {title}
      </>
    )
  }

  function SwarmTabBody(props: SidebarTabRuntimeProps): ReactNode {
    const cwd = props.useSessions && props.sessionId
      ? props.useSessions((sessions) => sessions.byId[props.sessionId!]?.cwd)
      : undefined
    return (
      <SwarmDashboard
        sessionId={props.sessionId}
        defaultWorkspacePath={cwd}
        mode="sidebar"
        initialSwarmId={sharedFocus.swarmId}
        initialMemberName={sharedFocus.memberName}
        onFocusChange={(focus) => {
          sharedFocus = focus
        }}
        onOpenMainWorkbench={liveLayout ? openMainWorkbench : undefined}
      />
    )
  }

  function SwarmMainPage(): ReactNode {
    return (
      <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        <SwarmDashboard
          mode="main"
          initialSwarmId={sharedFocus.swarmId}
          initialMemberName={sharedFocus.memberName}
          initialTab={sharedFocus.tab === 'graph' ? 'graph' : 'live'}
          onFocusChange={(focus) => {
            sharedFocus = focus
          }}
          onBackToChat={liveLayout ? backToConversation : undefined}
        />
      </div>
    )
  }

  /** Compact live Swarm status button seated inside DSH's conversation session header. */
  function SwarmHeaderPill(): ReactNode {
    const [swarms, setSwarms] = useState<SwarmSummary[]>([])
    const pillBtnRef = useRef<HTMLButtonElement | null>(null)
    const knownSwarmIdsRef = useRef<Set<string> | null>(null)

    useEffect(() => {
      let alive = true
      const load = (isInitial = false) => {
        void swarmApi
          .listSwarms()
          .then((list) => {
            if (!alive) return
            if (isInitial || knownSwarmIdsRef.current === null) {
              knownSwarmIdsRef.current = new Set(list.map((s) => s.id))
            } else {
              for (const s of list) knownSwarmIdsRef.current.add(s.id)
            }
            setSwarms(list)
          })
          .catch(() => {})
      }
      load(true)
      const unsub = swarmApi.subscribeEvents((ev) => {
        if (ev.type === 'swarm.updated') {
          const seen = knownSwarmIdsRef.current
          if (
            seen !== null &&
            !seen.has(ev.summary.id) &&
            ev.summary.status === 'active' &&
            Date.now() - ev.summary.updatedAt < 15_000 &&
            lastAutoOpenedSwarmId !== ev.summary.id
          ) {
            seen.add(ev.summary.id)
            lastAutoOpenedSwarmId = ev.summary.id
            sharedFocus = { swarmId: ev.summary.id, memberName: 'coordinator', tab: 'live' }
            openSideDashboard(pillBtnRef.current)
          }
          load(false)
        } else if (ev.type === 'swarm.member') {
          load(false)
        }
      })
      return () => {
        alive = false
        unsub()
      }
    }, [])

    const activeSwarms = swarms.filter((s) => s.status === 'active')
    const workingCount = activeSwarms.reduce((acc, s) => acc + s.activeCount, 0)

    return (
      <button
        ref={(el) => {
          pillBtnRef.current = el
          if (el) latestPillEl = el
        }}
        type="button"
        onClick={(e) => openSideDashboard(e.currentTarget)}
        title="在对话右侧打开蜂群星轨仪表盘，点击任意节点直达执行会话"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          height: 28,
          padding: '0 10px',
          borderRadius: 999,
          border:
            activeSwarms.length > 0
              ? '1px solid color-mix(in srgb, var(--dsw-alias-state-business-primary, #5686fe) 42%, transparent)'
              : '1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.14))',
          background:
            activeSwarms.length > 0
              ? 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #5686fe) 12%, transparent)'
              : 'transparent',
          color:
            activeSwarms.length > 0
              ? 'var(--dsw-alias-state-business-primary, #5686fe)'
              : 'var(--dsw-alias-label-secondary, inherit)',
          fontSize: 12,
          fontWeight: 500,
          cursor: 'pointer',
          whiteSpace: 'nowrap',
        }}
      >
        <SwarmHexIcon size={14} />
        <span>
          {activeSwarms.length > 0
            ? `蜂群 (${activeSwarms.length}) · ${workingCount > 0 ? `${workingCount} 执行中` : '待命'}`
            : '蜂群调度'}
        </span>
      </button>
    )
  }

  // 1. First-class Full-Page Main Workbench inside DeepSeek Harness (`sidebar.panellist` + `main` + session header pill)
  ctx.inject?.(['layout'], (layoutCtx) => {
    liveLayout = layoutCtx.layout ?? null
    layoutCtx.effect(() => () => {
      liveLayout = null
    }, 'dsh-plugin-swarm: layout ref')

    layoutCtx.effect(
      () =>
        layoutCtx.slots.inject('main', () =>
          layoutCtx.slots.register(
            {
              name: 'main',
              key: SWARM_PANEL_ID,
            },
            SwarmMainPage,
          ),
        ),
      'dsh-plugin-swarm: main workbench page',
    )

    layoutCtx.effect(
      () =>
        layoutCtx.slots.inject('sidebar.panellist', () =>
          layoutCtx.slots.register(
            {
              name: 'sidebar.panellist',
              id: SWARM_PANEL_ID,
              order: 5,
              label: '蜂群调度',
            },
            SwarmPanelIcon,
          ),
        ),
      'dsh-plugin-swarm: left sidebar panel entry',
    )

    layoutCtx.effect(
      () =>
        layoutCtx.slots.inject('conversation.session.header.actions', () =>
          layoutCtx.slots.register(
            {
              name: 'conversation.session.header.actions',
              id: 'swarm-workbench-pill',
              order: -15,
            },
            SwarmHeaderPill,
          ),
        ),
      'dsh-plugin-swarm: conversation header swarm pill',
    )
  })

  // 2. Optional keyboard shortcut to pop open the Swarm Workbench
  ctx.inject?.(['shortcuts'], (subCtx) => {
    if (!subCtx.shortcuts?.register) return
    subCtx.effect(
      () =>
        subCtx.shortcuts!.register({
          id: 'workspace.swarm',
          label: () => 'Swarm 蜂群调度台',
          aliases: ['swarm', 'swarm dashboard', 'agent swarm', '蜂群'],
          defaults: {
            'desktop:macos': { code: 'KeyS', modifiers: ['primary', 'shift'] },
            'desktop:windows': { code: 'KeyS', modifiers: ['primary', 'shift'] },
            'desktop:linux': { code: 'KeyS', modifiers: ['primary', 'shift'] },
            'web:macos': { code: 'KeyS', modifiers: ['primary', 'alt'] },
            'web:windows': { code: 'KeyS', modifiers: ['primary', 'alt'] },
          },
          regions: ['page', 'editable', 'terminal'],
          modals: [],
          resolve: ({ target: element }: { target: unknown }) => {
            if (liveLayout) {
              return {
                status: 'handled',
                run: () => openMainWorkbench(),
              }
            }
            const target = subCtx.sidebarRight.commandTarget?.(element)
            if (target === undefined) return { status: 'blocked', reason: '请先打开一个 DSH 会话' }
            return {
              status: 'handled',
              run: () => {
                subCtx.sidebarRight.openTabFromTarget?.(SWARM_TAB_KIND, target)
              },
            }
          },
        }),
      'dsh-plugin-swarm: shortcut',
    )
  })

  // 3. Keep Right-Sidebar companion tab + Guide Page entry card for side-by-side chat + swarm workflow
  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: SWARM_TAB_ID,
        kind: SWARM_TAB_KIND,
        priority: 'extension',
        keepMounted: true,
        title: () => 'Swarm',
        guide: [
          {
            id: 'swarm-dashboard',
            commandId: 'workspace.swarm',
            order: 15,
            title: () => 'Swarm 蜂群调度台',
            description: () => '多模型流式输出 · 思维链透视 · 星轨图谱',
            icon: SwarmHexIcon,
          },
        ],
      }),
    'dsh-plugin-swarm: sidebar tab type',
  )

  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.right.pane.tab', () =>
        ctx.slots.register({ name: 'sidebar.right.pane.tab', key: SWARM_TAB_ID }, SwarmTabBody),
      ),
    'dsh-plugin-swarm: sidebar tab body',
  )

  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.right.pane.tab.title', () =>
        ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: SWARM_TAB_ID }, SwarmTabTitle),
      ),
    'dsh-plugin-swarm: sidebar tab title',
  )
}
