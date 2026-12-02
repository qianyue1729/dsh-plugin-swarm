/**
 * Arbitrary-Depth Adaptive Radial Orbital + Hierarchical Tree Collaboration Graph (`v0.6.0`):
 *  - Arbitrary-depth recursive weighted orbital layout (`L0 -> L1 -> L2 -> L3 -> L4 -> L5+`)
 *    with density-adaptive ring radii, nested sub-sector arc bands, and automatic viewBox fit
 *    from 5 nodes up to 200+ nodes in BOTH narrow side-dashboard panes and wide main workbenches.
 *  - Refined DeepSeek Harness visual craft: smooth curved Bezier orbital filaments, polar compass ticks,
 *    role-differentiated node geometry (cobalt double-ring coordinator, chamfered hexagon L1/L2/L3 leads,
 *    diamond verifiers, satellite workers), adaptive label density, and light/dark CSS variable theming.
 *  - Direct Click-to-Session Drill-Down: click any node in sidebar mode (or double-click / click CTA in main)
 *    to immediately enter that node's live Execution Session (CoT + Tool Calls + Steering).
 *  - 60fps Organic-Growth Timeline Replay + Hover Spotlight + Pan / Wheel Zoom / Node Drag.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, ReactNode, WheelEvent as ReactWheelEvent } from 'react'
import type { SwarmBackendKind, SwarmMember, SwarmPost, SwarmSnapshot, SwarmSquad } from '../shared/types.ts'

export interface OrbitalGraphProps {
  snapshot: SwarmSnapshot
  /** Compact mode for the right-sidebar Dashboard pane (enables single-click straight into node session). */
  compact?: boolean
  onJumpToChannel?: (channel: string) => void
  onInspectMember?: (memberName: string) => void
}

type LayoutMode = 'orbital' | 'tree'

export interface Point {
  x: number
  y: number
}

export interface OrbitalSector {
  squad: SwarmSquad
  depth: number
  innerR: number
  outerR: number
  startAngle: number
  endAngle: number
  color: string
  memberCount: number
}

export interface OrbitalLayoutResult {
  positions: Record<string, Point>
  parentOf: Record<string, string>
  depths: Record<string, number>
  maxDepth: number
  ringRadii: number[]
  maxRadius: number
  sectors: OrbitalSector[]
  memberSectorColor: Record<string, string>
}

const SQUAD_COLORS = ['#5686fe', '#22c55e', '#f59e0b', '#a855f7', '#06b6d4', '#f43f5e', '#f97316', '#14b8a6']

const BACKEND_COLOR: Record<SwarmBackendKind, string> = {
  'dsh-in-process': '#5686fe',
  antigravity: '#22c55e',
  zcode: '#38bdf8',
  'claude-code': '#f59e0b',
  codex: '#22d3ee',
  opencode: '#a78bfa',
  'gemini-cli': '#ec4899',
  'custom-acp': '#94a3b8',
}

const BACKEND_SHORT: Record<SwarmBackendKind, string> = {
  'dsh-in-process': 'DSH',
  antigravity: 'AGY',
  zcode: 'ZC',
  'claude-code': 'CC',
  codex: 'CDX',
  opencode: 'OC',
  'gemini-cli': 'GEM',
  'custom-acp': 'ACP',
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v))
}

function easeOutBack(t: number): number {
  const c1 = 1.70158
  const c3 = c1 + 1
  return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2)
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
}

function polarToCart(r: number, angleRad: number): Point {
  return { x: Math.cos(angleRad) * r, y: Math.sin(angleRad) * r }
}

function hexPolygonPoints(r: number): string {
  const pts: string[] = []
  for (let i = 0; i < 6; i += 1) {
    const a = -Math.PI / 2 + (i * Math.PI) / 3
    pts.push(`${(Math.cos(a) * r).toFixed(1)},${(Math.sin(a) * r).toFixed(1)}`)
  }
  return pts.join(' ')
}

function diamondPolygonPoints(r: number): string {
  const d = r * 1.15
  return `0,${(-d).toFixed(1)} ${d.toFixed(1)},0 0,${d.toFixed(1)} ${(-d).toFixed(1)},0`
}

function describeSector(innerR: number, outerR: number, startAngle: number, endAngle: number): string {
  const sweep = Math.max(0.02, Math.min(Math.PI * 2 - 0.002, endAngle - startAngle))
  const end = startAngle + sweep
  const largeArc = sweep > Math.PI ? 1 : 0
  const p1 = polarToCart(outerR, startAngle)
  const p2 = polarToCart(outerR, end)
  const p3 = polarToCart(innerR, end)
  const p4 = polarToCart(innerR, startAngle)
  return [
    `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`,
    `A ${outerR.toFixed(1)} ${outerR.toFixed(1)} 0 ${largeArc} 1 ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`,
    `L ${p3.x.toFixed(1)} ${p3.y.toFixed(1)}`,
    `A ${innerR.toFixed(1)} ${innerR.toFixed(1)} 0 ${largeArc} 0 ${p4.x.toFixed(1)} ${p4.y.toFixed(1)}`,
    'Z',
  ].join(' ')
}

function curvedFilamentPath(a: Point, b: Point): string {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const dist = Math.hypot(dx, dy)
  if (dist < 1) return `M ${a.x.toFixed(1)} ${a.y.toFixed(1)} L ${b.x.toFixed(1)} ${b.y.toFixed(1)}`
  // Gentle radial-orbital curve bending slightly perpendicular to chord
  const bend = Math.min(34, dist * 0.14)
  const mx = (a.x + b.x) / 2 + (-dy / dist) * bend * 0.45
  const my = (a.y + b.y) / 2 + (dx / dist) * bend * 0.45
  return `M ${a.x.toFixed(1)} ${a.y.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${b.x.toFixed(1)} ${b.y.toFixed(1)}`
}

/**
 * Arbitrary-depth recursive weighted orbital layout:
 *  - Builds the exact fractal hierarchy rooted at `@coordinator` (handles L1..Lk nested sub-squads
 *    AND helper workers spawned recursively by workers).
 *  - Computes density-adaptive radii per depth ring so high-fan-out levels smoothly expand outward
 *    without node overlap.
 *  - Allocates angular wedges proportionally to subtree weight and generates nested sub-sector arc bands.
 */
export function computeOrbitalLayout(members: SwarmMember[], squads: SwarmSquad[]): OrbitalLayoutResult {
  const positions: Record<string, Point> = {}
  const depths: Record<string, number> = {}
  const memberSectorColor: Record<string, string> = {}
  const sectors: OrbitalSector[] = []

  if (members.length === 0) {
    return { positions, parentOf: {}, depths, maxDepth: 0, ringRadii: [0], maxRadius: 340, sectors, memberSectorColor }
  }

  const byName = new Map(members.map((m) => [m.name, m]))
  const squadById = new Map(squads.map((s) => [s.id, s]))
  const squadByLead = new Map(squads.map((s) => [s.leadName, s]))

  const root = members.find((m) => m.role === 'coordinator') ?? members[0]!
  const childrenMap = new Map<string, string[]>()
  const parentMap = new Map<string, string>()

  const addEdge = (parent: string, child: string) => {
    if (parent === child) return
    parentMap.set(child, parent)
    const list = childrenMap.get(parent) ?? []
    list.push(child)
    childrenMap.set(parent, list)
  }

  // Assign a unique structural parent to every non-root member
  for (const m of members) {
    if (m.name === root.name) continue
    const ledSquad = squadByLead.get(m.name)
    if (ledSquad) {
      if (ledSquad.parentSquadId) {
        const parentSq = squadById.get(ledSquad.parentSquadId)
        if (parentSq && byName.has(parentSq.leadName) && parentSq.leadName !== m.name) {
          addEdge(parentSq.leadName, m.name)
          continue
        }
      }
      if (m.parentName && byName.has(m.parentName) && m.parentName !== m.name) {
        addEdge(m.parentName, m.name)
      } else {
        addEdge(root.name, m.name)
      }
      continue
    }

    // Worker / verifier: if inside a squad, attach to same-squad parent (supports worker->helper recursion!)
    // or else to the squad's lead (even when coordinator provisioned the squad's initial workers).
    if (m.squadId) {
      const sq = squadById.get(m.squadId)
      const explicitParent = m.parentName ? byName.get(m.parentName) : undefined
      if (explicitParent && explicitParent.name !== m.name && explicitParent.squadId === m.squadId) {
        addEdge(explicitParent.name, m.name)
      } else if (sq && byName.has(sq.leadName) && sq.leadName !== m.name) {
        addEdge(sq.leadName, m.name)
      } else {
        addEdge(root.name, m.name)
      }
    } else if (m.parentName && byName.has(m.parentName) && m.parentName !== m.name) {
      addEdge(m.parentName, m.name)
    } else {
      addEdge(root.name, m.name)
    }
  }

  // Break any accidental cycles and attach any disconnected component to root
  const reachable = new Set<string>()
  const bfsQueue: Array<{ name: string; depth: number }> = [{ name: root.name, depth: 0 }]
  reachable.add(root.name)
  depths[root.name] = 0

  while (bfsQueue.length > 0) {
    const cur = bfsQueue.shift()!
    const kids = childrenMap.get(cur.name) ?? []
    const cleanKids: string[] = []
    for (const k of kids) {
      if (reachable.has(k)) continue
      reachable.add(k)
      depths[k] = cur.depth + 1
      cleanKids.push(k)
      bfsQueue.push({ name: k, depth: cur.depth + 1 })
    }
    childrenMap.set(cur.name, cleanKids)
  }

  for (const m of members) {
    if (!reachable.has(m.name)) {
      reachable.add(m.name)
      depths[m.name] = 1
      parentMap.set(m.name, root.name)
      const list = childrenMap.get(root.name) ?? []
      list.push(m.name)
      childrenMap.set(root.name, list)
    }
  }

  // Sort children deterministically: nested squad leads grouped cleanly alongside workers
  for (const [parent, kids] of childrenMap.entries()) {
    kids.sort((a, b) => {
      const aLead = squadByLead.has(a) ? 0 : 1
      const bLead = squadByLead.has(b) ? 0 : 1
      if (aLead !== bLead) return aLead - bLead
      return (byName.get(a)?.createdAt ?? 0) - (byName.get(b)?.createdAt ?? 0)
    })
    childrenMap.set(parent, kids)
  }

  // Count nodes per depth & compute adaptive ring radii
  let maxDepth = 0
  const countAtDepth = new Map<number, number>()
  for (const d of Object.values(depths)) {
    if (d > maxDepth) maxDepth = d
    countAtDepth.set(d, (countAtDepth.get(d) ?? 0) + 1)
  }

  const ringRadii: number[] = [0]
  for (let d = 1; d <= maxDepth; d += 1) {
    const prev = ringRadii[d - 1] ?? 0
    const count = countAtDepth.get(d) ?? 1
    const minStep = d === 1 ? 162 : d === 2 ? 132 : 116
    const arcPerNode = d === 1 ? 106 : d === 2 ? 78 : 64
    const circumferenceNeed = (count * arcPerNode) / (Math.PI * 2)
    ringRadii[d] = Math.round(Math.max(prev + minStep, circumferenceNeed))
  }

  // Compute recursive subtree leaf weights & color inheritance
  const weightMap = new Map<string, number>()
  const subtreeSizeMap = new Map<string, number>()
  const computeWeight = (name: string): number => {
    const kids = childrenMap.get(name) ?? []
    if (kids.length === 0) {
      weightMap.set(name, 1)
      subtreeSizeMap.set(name, 1)
      return 1
    }
    let wSum = 0
    let sizeSum = 1
    for (const k of kids) {
      wSum += computeWeight(k)
      sizeSum += subtreeSizeMap.get(k) ?? 1
    }
    const effective = Math.max(1.15, wSum)
    weightMap.set(name, effective)
    subtreeSizeMap.set(name, sizeSum)
    return effective
  }
  computeWeight(root.name)

  // Assign sector colors from top-level branches downward
  const rootKids = childrenMap.get(root.name) ?? []
  const assignColor = (name: string, color: string) => {
    memberSectorColor[name] = color
    for (const k of childrenMap.get(name) ?? []) {
      assignColor(k, color)
    }
  }
  memberSectorColor[root.name] = '#5686fe'
  rootKids.forEach((child, idx) => {
    assignColor(child, SQUAD_COLORS[idx % SQUAD_COLORS.length]!)
  })

  // Recursively assign angular spans & Cartesian positions
  const nodeAngle = new Map<string, number>()
  const subtreeSpan = new Map<string, { start: number; end: number; maxR: number }>()
  positions[root.name] = { x: 0, y: 0 }

  const placeSubtree = (name: string, startAngle: number, endAngle: number, radialJitter = 0): number => {
    const d = depths[name] ?? 0
    const mid = (startAngle + endAngle) / 2
    let r = (ringRadii[d] ?? 0) + radialJitter
    if (d > 0) {
      positions[name] = polarToCart(r, mid)
      nodeAngle.set(name, mid)
    }

    const kids = childrenMap.get(name) ?? []
    let maxR = r
    if (kids.length > 0) {
      const span = endAngle - startAngle
      // Keep clean breathing padding between sibling sectors
      const pad = d === 0 ? 0 : Math.min(0.08, span * 0.06)
      const usable = Math.max(0.04, span - pad * 2)
      const weighted = kids.map((k) => Math.pow(weightMap.get(k) ?? 1, 0.86))
      const totalW = weighted.reduce((a, b) => a + b, 0) || 1
      const allLeaves = kids.every((k) => (childrenMap.get(k) ?? []).length === 0)
      const staggerLeaves = allLeaves && kids.length >= 7

      let cursor = startAngle + pad
      kids.forEach((k, idx) => {
        const share = (weighted[idx]! / totalW) * usable
        const childJitter = staggerLeaves ? (idx % 2 === 0 ? -18 : 18) : 0
        const childMaxR = placeSubtree(k, cursor, cursor + share, childJitter)
        if (childMaxR > maxR) maxR = childMaxR
        cursor += share
      })
    }

    subtreeSpan.set(name, { start: startAngle, end: endAngle, maxR })
    return maxR
  }

  let globalMaxR = ringRadii[maxDepth] ?? 165
  if (rootKids.length > 0) {
    const fullCircle = Math.PI * 2
    const weighted = rootKids.map((k) => Math.pow(weightMap.get(k) ?? 1, 0.86))
    const totalW = weighted.reduce((a, b) => a + b, 0) || 1
    const gap = rootKids.length > 1 ? Math.min(0.09, 0.24 / rootKids.length) : 0
    let cursor = -Math.PI / 2
    rootKids.forEach((k, idx) => {
      const share = (weighted[idx]! / totalW) * fullCircle
      const start = cursor + gap / 2
      const end = cursor + share - gap / 2
      const subMax = placeSubtree(k, start, Math.max(start + 0.05, end))
      if (subMax > globalMaxR) globalMaxR = subMax
      cursor += share
    })
  }

  // Build nested sector & sub-sector wedges for ALL squads at ANY depth!
  const sortedSquads = [...squads].sort((a, b) => a.depth - b.depth)
  for (const sq of sortedSquads) {
    const span = subtreeSpan.get(sq.leadName)
    const leadDepth = depths[sq.leadName] ?? sq.depth
    if (!span) continue
    const leadR = ringRadii[leadDepth] ?? 162
    const innerR =
      sq.depth === 1
        ? Math.max(78, leadR - 68)
        : Math.max(84, leadR - 36)
    const outerR = Math.max(leadR + 46, span.maxR + (sq.depth === 1 ? 48 : 32))
    sectors.push({
      squad: sq,
      depth: sq.depth,
      innerR,
      outerR,
      startAngle: span.start,
      endAngle: span.end,
      color: memberSectorColor[sq.leadName] ?? SQUAD_COLORS[0]!,
      memberCount: subtreeSizeMap.get(sq.leadName) ?? 1,
    })
    if (outerR > globalMaxR) globalMaxR = outerR
  }

  const parentOf: Record<string, string> = {}
  for (const [child, parent] of parentMap.entries()) parentOf[child] = parent

  return {
    positions,
    parentOf,
    depths,
    maxDepth,
    ringRadii,
    maxRadius: Math.max(300, globalMaxR),
    sectors,
    memberSectorColor,
  }
}

function computeTreeLayout(members: SwarmMember[]): { positions: Record<string, Point>; maxExtent: number } {
  const positions: Record<string, Point> = {}
  const children = new Map<string, SwarmMember[]>()
  const roots: SwarmMember[] = []
  const byName = new Map(members.map((m) => [m.name, m]))

  for (const m of members) {
    if (!m.parentName || !byName.has(m.parentName) || m.parentName === m.name) {
      roots.push(m)
    } else {
      const list = children.get(m.parentName) ?? []
      list.push(m)
      children.set(m.parentName, list)
    }
  }

  let leafX = 0
  const dx = 136
  const dy = 128

  const place = (node: SwarmMember, depth: number): number => {
    const kids = children.get(node.name) ?? []
    if (kids.length === 0) {
      const x = leafX * dx
      leafX += 1
      positions[node.name] = { x, y: depth * dy }
      return x
    }
    const xs = kids.map((k) => place(k, depth + 1))
    const mid = (xs[0]! + xs[xs.length - 1]!) / 2
    positions[node.name] = { x: mid, y: depth * dy }
    return mid
  }

  roots.forEach((r) => place(r, 0))
  const pts = Object.values(positions)
  let maxExtent = 340
  if (pts.length > 0) {
    const minX = Math.min(...pts.map((p) => p.x))
    const maxX = Math.max(...pts.map((p) => p.x))
    const minY = Math.min(...pts.map((p) => p.y))
    const maxY = Math.max(...pts.map((p) => p.y))
    const cx = (minX + maxX) / 2
    const cy = (minY + maxY) / 2
    for (const key of Object.keys(positions)) {
      const nx = positions[key]!.x - cx
      const ny = positions[key]!.y - cy
      positions[key] = { x: nx, y: ny }
      maxExtent = Math.max(maxExtent, Math.abs(nx) + 90, Math.abs(ny) + 90)
    }
  }
  return { positions, maxExtent }
}

/**
 * Computes each member's organic birth index on the post timeline `0..posts.length-1`.
 * Coordinator is always born at step 0; each other member emerges when first mentioned or authored (or by createdAt order).
 */
export function computeMemberBirthSteps(members: SwarmMember[], posts: SwarmPost[]): Record<string, number> {
  const births: Record<string, number> = {}
  const maxStep = Math.max(0, posts.length - 1)
  const byName = new Map(members.map((m) => [m.name, m]))

  for (const m of members) {
    if (m.role === 'coordinator') {
      births[m.name] = 0
      continue
    }
    const lower = m.name.toLowerCase()
    const firstPostIdx = posts.findIndex(
      (p) => p.author.toLowerCase() === lower || p.mentions.includes(lower),
    )
    if (firstPostIdx >= 0) {
      births[m.name] = firstPostIdx
    } else if (posts.length > 0) {
      const idx = posts.findIndex((p) => p.createdAt >= m.createdAt)
      births[m.name] = idx >= 0 ? idx : maxStep
    } else {
      births[m.name] = 0
    }
  }

  for (let pass = 0; pass < 6; pass += 1) {
    for (const m of members) {
      if (m.parentName && byName.has(m.parentName)) {
        const pb = births[m.parentName] ?? 0
        const cb = births[m.name] ?? 0
        if (pb > cb) births[m.parentName] = cb
      }
    }
  }
  return births
}

export function OrbitalGraph({
  snapshot,
  compact = false,
  onJumpToChannel,
  onInspectMember,
}: OrbitalGraphProps): ReactNode {
  const [layout, setLayout] = useState<LayoutMode>('orbital')
  const [organicGrowth, setOrganicGrowth] = useState(true)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState<Point>({ x: 0, y: 0 })
  const [dragOverrides, setDragOverrides] = useState<Record<string, Point>>({})
  const [selectedName, setSelectedName] = useState<string | null>(null)
  const [hoveredName, setHoveredName] = useState<string | null>(null)

  const posts = snapshot.posts
  const [replayIndex, setReplayIndex] = useState<number>(Math.max(0, posts.length - 1))
  const [stepProgress, setStepProgress] = useState<number>(1)
  const [isPlaying, setIsPlaying] = useState(false)
  const [speed, setSpeed] = useState<0.5 | 1 | 2>(1)

  const panStartRef = useRef<{ mx: number; my: number; px: number; py: number } | null>(null)
  const dragNodeRef = useRef<{ name: string; mx: number; my: number; ox: number; oy: number; moved: boolean } | null>(null)

  const prevSwarmIdRef = useRef(snapshot.id)
  useEffect(() => {
    if (prevSwarmIdRef.current !== snapshot.id) {
      prevSwarmIdRef.current = snapshot.id
      setZoom(1)
      setPan({ x: 0, y: 0 })
      setDragOverrides({})
      setSelectedName(null)
      setReplayIndex(Math.max(0, posts.length - 1))
      setIsPlaying(false)
    }
  }, [snapshot.id, posts.length])

  const prevLenRef = useRef(posts.length)
  useEffect(() => {
    if (posts.length !== prevLenRef.current) {
      if (!isPlaying && replayIndex >= prevLenRef.current - 1) {
        setReplayIndex(Math.max(0, posts.length - 1))
        setStepProgress(1)
      } else if (replayIndex >= posts.length) {
        setReplayIndex(Math.max(0, posts.length - 1))
      }
      prevLenRef.current = posts.length
    }
  }, [posts.length, isPlaying, replayIndex])

  useEffect(() => {
    if (!organicGrowth) {
      setStepProgress(1)
      return
    }
    let raf = 0
    const start = performance.now()
    const duration = Math.round(520 / speed)
    setStepProgress(0.05)
    const tick = (now: number) => {
      const p = clamp01((now - start) / duration)
      setStepProgress(p)
      if (p < 1) raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [replayIndex, organicGrowth, speed])

  useEffect(() => {
    if (!isPlaying || posts.length <= 1) return
    const intervalMs = Math.round(1350 / speed)
    const timer = setInterval(() => {
      setReplayIndex((curr) => {
        if (curr >= posts.length - 1) {
          setIsPlaying(false)
          return curr
        }
        return curr + 1
      })
    }, intervalMs)
    return () => clearInterval(timer)
  }, [isPlaying, speed, posts.length])

  const orbitalData = useMemo(
    () => computeOrbitalLayout(snapshot.members, snapshot.squads),
    [snapshot.members, snapshot.squads],
  )
  const treeData = useMemo(() => computeTreeLayout(snapshot.members), [snapshot.members])

  const basePositions = layout === 'orbital' ? orbitalData.positions : treeData.positions
  const sectors = layout === 'orbital' ? orbitalData.sectors : []
  const ringRadii = layout === 'orbital' ? orbitalData.ringRadii : []
  const maxDepth = orbitalData.maxDepth
  const viewHalf = Math.round((layout === 'orbital' ? orbitalData.maxRadius : treeData.maxExtent) + (compact ? 42 : 66))

  const birthSteps = useMemo(() => computeMemberBirthSteps(snapshot.members, posts), [snapshot.members, posts])

  const { visibleMembers, animatedPositions, nodeScales } = useMemo(() => {
    const memberByName = new Map(snapshot.members.map((m) => [m.name, m]))
    const currentStep = Math.min(Math.max(0, replayIndex), Math.max(0, posts.length - 1))
    const rawPos = (name: string): Point => dragOverrides[name] ?? basePositions[name] ?? { x: 0, y: 0 }

    const vis: SwarmMember[] = []
    const animPos: Record<string, Point> = {}
    const scales: Record<string, number> = {}

    for (const m of snapshot.members) {
      const birth = birthSteps[m.name] ?? 0
      if (organicGrowth && posts.length > 0 && birth > currentStep) continue
      vis.push(m)
      const target = rawPos(m.name)
      if (organicGrowth && posts.length > 0 && birth === currentStep && m.role !== 'coordinator') {
        const parentPt = m.parentName && memberByName.has(m.parentName) ? rawPos(m.parentName) : { x: 0, y: 0 }
        const tMove = easeInOutCubic(stepProgress)
        const tScale = Math.max(0.15, easeOutBack(stepProgress))
        animPos[m.name] = {
          x: parentPt.x + (target.x - parentPt.x) * tMove,
          y: parentPt.y + (target.y - parentPt.y) * tMove,
        }
        scales[m.name] = tScale
      } else {
        animPos[m.name] = target
        scales[m.name] = 1
      }
    }
    return { visibleMembers: vis, animatedPositions: animPos, nodeScales: scales }
  }, [snapshot.members, birthSteps, replayIndex, posts.length, organicGrowth, dragOverrides, basePositions, stepProgress])

  const visibleSet = useMemo(() => new Set(visibleMembers.map((m) => m.name)), [visibleMembers])
  const nodePos = (name: string): Point => animatedPositions[name] ?? basePositions[name] ?? { x: 0, y: 0 }

  const squadByLead = useMemo(() => new Map(snapshot.squads.map((s) => [s.leadName, s])), [snapshot.squads])

  const hierarchyEdges = useMemo(() => {
    return visibleMembers
      .map((m) => {
        const from = orbitalData.parentOf[m.name]
        if (!from || from === m.name || !visibleSet.has(from)) return null
        return {
          from,
          to: m.name,
          id: `${from}->${m.name}`,
          color: orbitalData.memberSectorColor[m.name] ?? '#5686fe',
        }
      })
      .filter((x): x is { from: string; to: string; id: string; color: string } => Boolean(x))
  }, [visibleMembers, visibleSet, orbitalData.parentOf, orbitalData.memberSectorColor])

  const { trafficCounts, activePost, activeBeams } = useMemo(() => {
    const counts = new Map<string, number>()
    const memberNames = new Map(visibleMembers.map((m) => [m.name.toLowerCase(), m.name]))
    const squadLeads = new Map(snapshot.squads.map((s) => [s.id.toLowerCase(), s.leadName]))

    const resolveTargets = (p: SwarmPost): string[] => {
      const res: string[] = []
      for (const raw of p.mentions) {
        if (raw === 'all') {
          for (const m of visibleMembers) {
            if (m.name !== p.author && m.channels.includes(p.channel)) res.push(m.name)
          }
        } else {
          const hit = memberNames.get(raw) ?? (visibleSet.has(squadLeads.get(raw) ?? '') ? squadLeads.get(raw) : undefined)
          if (hit && hit !== p.author) res.push(hit)
        }
      }
      return [...new Set(res)]
    }

    const limit = Math.min(posts.length - 1, Math.max(0, replayIndex))
    for (let i = 0; i <= limit; i += 1) {
      const p = posts[i]
      if (!p || !memberNames.has(p.author.toLowerCase())) continue
      const from = memberNames.get(p.author.toLowerCase())!
      for (const to of resolveTargets(p)) {
        const key = `${from}=>${to}`
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
    }

    const current = posts[limit] ?? null
    const beams: Array<{ from: string; to: string; isReject: boolean; isDone: boolean; isFailover: boolean }> = []
    if (current) {
      const from = memberNames.get(current.author.toLowerCase()) ?? (current.author === 'swarm-monitor' ? 'coordinator' : null)
      if (from && visibleSet.has(from)) {
        for (const to of resolveTargets(current)) {
          beams.push({
            from,
            to,
            isReject: current.tags.includes('reject') || current.tags.includes('retro-required'),
            isDone: current.tags.includes('done'),
            isFailover: current.tags.includes('failover'),
          })
        }
      }
    }

    return { trafficCounts: counts, activePost: current, activeBeams: beams }
  }, [posts, replayIndex, visibleMembers, visibleSet, snapshot.squads])

  const spotlightSet = useMemo(() => {
    const focus = hoveredName ?? selectedName
    if (!focus) return null
    const set = new Set<string>([focus])
    for (const edge of hierarchyEdges) {
      if (edge.from === focus) set.add(edge.to)
      if (edge.to === focus) set.add(edge.from)
    }
    for (const key of trafficCounts.keys()) {
      const [from, to] = key.split('=>')
      if (from === focus && to) set.add(to)
      if (to === focus && from) set.add(from)
    }
    return set
  }, [hoveredName, selectedName, hierarchyEdges, trafficCounts])

  const selectedMember = selectedName ? snapshot.members.find((m) => m.name === selectedName) ?? null : null
  const isDense = visibleMembers.length > 26 && zoom < 1.15

  const onCanvasMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('[data-node-handle="true"]')) return
    panStartRef.current = { mx: e.clientX, my: e.clientY, px: pan.x, py: pan.y }
  }

  const onCanvasMouseMove = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (dragNodeRef.current) {
      const d = dragNodeRef.current
      const dist = Math.hypot(e.clientX - d.mx, e.clientY - d.my)
      if (dist > 4) d.moved = true
      if (d.moved) {
        const scaleRatio = (viewHalf * 2) / Math.max(320, e.currentTarget.clientWidth || 640)
        const nx = d.ox + ((e.clientX - d.mx) * scaleRatio) / zoom
        const ny = d.oy + ((e.clientY - d.my) * scaleRatio) / zoom
        setDragOverrides((prev) => ({ ...prev, [d.name]: { x: nx, y: ny } }))
      }
      return
    }
    if (panStartRef.current) {
      const p = panStartRef.current
      const scaleRatio = (viewHalf * 2) / Math.max(320, e.currentTarget.clientWidth || 640)
      setPan({ x: p.px + (e.clientX - p.mx) * scaleRatio, y: p.py + (e.clientY - p.my) * scaleRatio })
    }
  }

  const onCanvasMouseUp = () => {
    panStartRef.current = null
    dragNodeRef.current = null
  }

  const onWheel = (e: ReactWheelEvent<HTMLDivElement>) => {
    e.preventDefault()
    const factor = e.deltaY > 0 ? 0.9 : 1.11
    setZoom((z) => Math.max(0.35, Math.min(3.2, Number((z * factor).toFixed(3)))))
  }

  const togglePlay = () => {
    if (posts.length <= 1) return
    if (!isPlaying && replayIndex >= posts.length - 1) {
      setReplayIndex(0)
    }
    setIsPlaying((v) => !v)
  }

  const resetViewport = () => {
    setZoom(1)
    setPan({ x: 0, y: 0 })
    setDragOverrides({})
  }

  const handleNodeClick = (memberName: string) => {
    if (dragNodeRef.current?.moved) return
    if (compact && onInspectMember) {
      // In side-dashboard mode, single-click enters that node's execution session directly (Antigravity parity!)
      onInspectMember(memberName)
      return
    }
    setSelectedName((prev) => (prev === memberName ? null : memberName))
  }

  return (
    <div className="dsh-swarm-graph-wrap" data-compact={compact ? 'true' : 'false'}>
      {/* Graph Top Controls */}
      <div className="dsh-swarm-graph-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`dsh-swarm-btn dsh-swarm-btn-sm ${layout === 'orbital' ? 'dsh-swarm-btn-primary' : ''}`}
            onClick={() => {
              setLayout('orbital')
              setDragOverrides({})
              setZoom(1)
              setPan({ x: 0, y: 0 })
            }}
          >
            星轨
          </button>
          <button
            type="button"
            className={`dsh-swarm-btn dsh-swarm-btn-sm ${layout === 'tree' ? 'dsh-swarm-btn-primary' : ''}`}
            onClick={() => {
              setLayout('tree')
              setDragOverrides({})
              setZoom(1)
              setPan({ x: 0, y: 0 })
            }}
          >
            层级树
          </button>
          <button
            type="button"
            className={`dsh-swarm-btn dsh-swarm-btn-sm ${organicGrowth ? 'dsh-swarm-btn-primary' : ''}`}
            onClick={() => setOrganicGrowth((v) => !v)}
            title="开启后回放时节点按诞生时间从父节点有机生长弹射"
          >
            🌱 生长 {organicGrowth ? 'ON' : 'OFF'}
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
          <span className="dsh-swarm-pill" data-tone="accent">
            {visibleMembers.length}/{snapshot.members.length} 节点 · {snapshot.squads.length} 扇区
            {maxDepth > 0 ? ` · L${maxDepth}` : ''}
          </span>
          <button
            type="button"
            className="dsh-swarm-btn dsh-swarm-btn-sm"
            onClick={resetViewport}
            title="自适应居中全览"
          >
            ⊞ 全览
          </button>
        </div>
      </div>

      {/* Main Interactive SVG Canvas */}
      <div
        className="dsh-swarm-graph-canvas"
        onMouseDown={onCanvasMouseDown}
        onMouseMove={onCanvasMouseMove}
        onMouseUp={onCanvasMouseUp}
        onMouseLeave={() => {
          onCanvasMouseUp()
          setHoveredName(null)
        }}
        onWheel={onWheel}
      >
        <svg
          width="100%"
          height="100%"
          viewBox={`${-viewHalf} ${-viewHalf} ${viewHalf * 2} ${viewHalf * 2}`}
          preserveAspectRatio="xMidYMid meet"
        >
          <defs>
            <radialGradient id="dsh-swarm-core-halo" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#5686fe" stopOpacity="0.34" />
              <stop offset="62%" stopColor="#5686fe" stopOpacity="0.08" />
              <stop offset="100%" stopColor="#5686fe" stopOpacity="0" />
            </radialGradient>
            <marker id="dsh-swarm-arrow-active" markerWidth="8" markerHeight="8" refX="7" refY="3.5" orient="auto">
              <path d="M0,0 L8,3.5 L0,7 Z" fill="#5686fe" />
            </marker>
            <marker id="dsh-swarm-arrow-reject" markerWidth="8" markerHeight="8" refX="7" refY="3.5" orient="auto">
              <path d="M0,0 L8,3.5 L0,7 Z" fill="#f43f5e" />
            </marker>
            <marker id="dsh-swarm-arrow-done" markerWidth="8" markerHeight="8" refX="7" refY="3.5" orient="auto">
              <path d="M0,0 L8,3.5 L0,7 Z" fill="#22c55e" />
            </marker>
            <marker id="dsh-swarm-arrow-failover" markerWidth="8" markerHeight="8" refX="7" refY="3.5" orient="auto">
              <path d="M0,0 L8,3.5 L0,7 Z" fill="#f59e0b" />
            </marker>
            <filter id="dsh-swarm-glow" x="-30%" y="-30%" width="160%" height="160%">
              <feGaussianBlur stdDeviation="3.5" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>

          <g transform={`translate(${pan.x}, ${pan.y}) scale(${zoom})`}>
            {/* Orbital Compass Reticle, Dynamic Arbitrary-Depth Rings & Nested Sector Wedges */}
            {layout === 'orbital' && (
              <g>
                {/* Ambient core glow */}
                <circle cx={0} cy={0} r={Math.min(130, (ringRadii[1] ?? 162) * 0.72)} fill="url(#dsh-swarm-core-halo)" />

                {/* Subtle 12-spoke polar compass hairlines */}
                {Array.from({ length: 12 }).map((_, idx) => {
                  const ang = (idx * Math.PI) / 6
                  const p0 = polarToCart(44, ang)
                  const p1 = polarToCart(orbitalData.maxRadius + 16, ang)
                  return (
                    <line
                      key={`spoke-${idx}`}
                      x1={p0.x}
                      y1={p0.y}
                      x2={p1.x}
                      y2={p1.y}
                      stroke="var(--sw-border)"
                      strokeOpacity={idx % 3 === 0 ? 0.55 : 0.25}
                      strokeWidth={0.8}
                    />
                  )
                })}

                {/* Dynamic concentric depth guide rings (L1, L2, L3, ... Lk) */}
                {ringRadii.slice(1).map((r, idx) => {
                  const depthNum = idx + 1
                  return (
                    <g key={`ring-${depthNum}`}>
                      <circle
                        cx={0}
                        cy={0}
                        r={r}
                        fill="none"
                        stroke="var(--sw-border-strong)"
                        strokeOpacity={depthNum === 1 ? 0.52 : 0.34}
                        strokeWidth={depthNum === 1 ? 1.15 : 0.9}
                        strokeDasharray={depthNum === 1 ? '4 5' : '2 6'}
                      />
                      <text
                        x={6}
                        y={-r + 12}
                        fill="var(--sw-text-dim)"
                        fontSize={9.5}
                        fontWeight={600}
                        fontFamily="ui-monospace, Consolas, monospace"
                      >
                        L{depthNum}
                      </text>
                    </g>
                  )
                })}

                {/* Nested Squad & Sub-Squad Sector Wedges */}
                {sectors
                  .filter((sec) => visibleSet.has(sec.squad.leadName))
                  .map((sec) => {
                    const mid = (sec.startAngle + sec.endAngle) / 2
                    const labelR = sec.outerR + (sec.depth === 1 ? 16 : 12)
                    const labelPt = polarToCart(labelR, mid)
                    const dimmed = spotlightSet && !spotlightSet.has(sec.squad.leadName)
                    const isSub = sec.depth > 1
                    return (
                      <g
                        key={sec.squad.id}
                        style={{ opacity: dimmed ? 0.26 : 1, transition: 'opacity 0.18s ease' }}
                      >
                        <path
                          d={describeSector(sec.innerR, sec.outerR, sec.startAngle, sec.endAngle)}
                          fill={sec.color}
                          fillOpacity={isSub ? 0.045 : 0.055}
                          stroke={sec.color}
                          strokeOpacity={isSub ? 0.34 : 0.24}
                          strokeWidth={isSub ? 1.1 : 1}
                          strokeDasharray={isSub ? '5 4' : undefined}
                        />
                        <text
                          x={labelPt.x}
                          y={labelPt.y}
                          textAnchor="middle"
                          fill={sec.color}
                          fillOpacity={0.9}
                          fontSize={isSub ? 9.5 : 10.8}
                          fontWeight={700}
                          fontFamily="ui-monospace, Consolas, monospace"
                        >
                          {isSub ? `L${sec.depth} · ` : ''}#{sec.squad.channel}
                        </text>
                      </g>
                    )
                  })}
              </g>
            )}

            {/* Structural Parent -> Child Curved Orbital Filaments */}
            {hierarchyEdges.map((edge) => {
              const a = nodePos(edge.from)
              const b = nodePos(edge.to)
              const highlighted = !spotlightSet || (spotlightSet.has(edge.from) && spotlightSet.has(edge.to))
              return (
                <path
                  key={edge.id}
                  d={layout === 'orbital' ? curvedFilamentPath(a, b) : `M ${a.x} ${a.y} L ${b.x} ${b.y}`}
                  fill="none"
                  stroke={edge.color}
                  strokeOpacity={highlighted ? 0.42 : 0.08}
                  strokeWidth={highlighted ? 1.65 : 1}
                />
              )
            })}

            {/* Accumulated Communication Traffic Curves */}
            {[...trafficCounts.entries()].map(([key, count]) => {
              const [from, to] = key.split('=>')
              if (!from || !to) return null
              const a = nodePos(from)
              const b = nodePos(to)
              const mx = (a.x + b.x) / 2 + (b.y - a.y) * 0.16
              const my = (a.y + b.y) / 2 - (b.x - a.x) * 0.16
              const highlighted = !spotlightSet || from === hoveredName || to === hoveredName || from === selectedName || to === selectedName
              return (
                <path
                  key={key}
                  d={`M ${a.x.toFixed(1)} ${a.y.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${b.x.toFixed(1)} ${b.y.toFixed(1)}`}
                  fill="none"
                  stroke="#5686fe"
                  strokeOpacity={highlighted ? 0.34 : 0.05}
                  strokeWidth={Math.min(3.6, 1 + count * 0.4)}
                />
              )
            })}

            {/* Active Chronological Replay Message Pulse Beams */}
            {activeBeams.map((beam, i) => {
              const a = nodePos(beam.from)
              const b = nodePos(beam.to)
              const mx = (a.x + b.x) / 2 + (b.y - a.y) * 0.2
              const my = (a.y + b.y) / 2 - (b.x - a.x) * 0.2
              const stroke = beam.isReject ? '#f43f5e' : beam.isFailover ? '#f59e0b' : beam.isDone ? '#22c55e' : '#5686fe'
              const marker = beam.isReject
                ? 'url(#dsh-swarm-arrow-reject)'
                : beam.isFailover
                  ? 'url(#dsh-swarm-arrow-failover)'
                  : beam.isDone
                    ? 'url(#dsh-swarm-arrow-done)'
                    : 'url(#dsh-swarm-arrow-active)'
              const pathD = `M ${a.x.toFixed(1)} ${a.y.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${b.x.toFixed(1)} ${b.y.toFixed(1)}`
              return (
                <g key={`${beam.from}-${beam.to}-${i}`} filter="url(#dsh-swarm-glow)">
                  <path d={pathD} fill="none" stroke={stroke} strokeWidth={2.6} markerEnd={marker} />
                  <circle r={4} fill="#ffffff">
                    <animateMotion dur="1.15s" repeatCount="indefinite" path={pathD} />
                  </circle>
                </g>
              )
            })}

            {/* Role-Differentiated Agent Nodes */}
            {visibleMembers.map((m) => {
              const pt = nodePos(m.name)
              const scale = nodeScales[m.name] ?? 1
              const color = BACKEND_COLOR[m.backend] ?? '#5686fe'
              const squadLed = squadByLead.get(m.name)
              const radius =
                m.role === 'coordinator'
                  ? 30
                  : m.role === 'squad_lead'
                    ? Math.max(19, 24 - ((squadLed?.depth ?? 1) - 1) * 1.5)
                    : m.role === 'verifier'
                      ? 17
                      : 17.5
              const isSelected = selectedName === m.name
              const isHovered = hoveredName === m.name
              const isActiveSender = activePost?.author.toLowerCase() === m.name.toLowerCase()
              const isHibernated = m.state === 'hibernated'
              const isWorking = m.state === 'working'
              const isAwaiting = m.state === 'awaiting'
              const isPausedQuota = m.state === 'paused_quota' || m.state === 'error'
              const isKilled = m.state === 'killed'
              const dimmed = spotlightSet && !spotlightSet.has(m.name)
              const showFullLabel = !isDense || m.role === 'coordinator' || m.role === 'squad_lead' || isHovered || isSelected || Boolean(spotlightSet?.has(m.name))
              const strokeColor = isSelected || isHovered ? 'var(--sw-text)' : isPausedQuota ? '#f43f5e' : isAwaiting ? '#f59e0b' : color

              return (
                <g
                  key={m.name}
                  data-node-handle="true"
                  data-testid={`dsh-swarm-graph-node-${m.name}`}
                  transform={`translate(${pt.x.toFixed(1)}, ${pt.y.toFixed(1)}) scale(${scale.toFixed(3)})`}
                  style={{
                    cursor: 'pointer',
                    opacity: isKilled ? 0.34 : dimmed ? 0.22 : 1,
                    transition: 'opacity 0.16s ease',
                  }}
                  onMouseEnter={() => setHoveredName(m.name)}
                  onMouseLeave={() => setHoveredName((h) => (h === m.name ? null : h))}
                  onMouseDown={(e) => {
                    e.stopPropagation()
                    dragNodeRef.current = { name: m.name, mx: e.clientX, my: e.clientY, ox: pt.x, oy: pt.y, moved: false }
                  }}
                  onClick={(e) => {
                    e.stopPropagation()
                    handleNodeClick(m.name)
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation()
                    onInspectMember?.(m.name)
                  }}
                >
                  <title>
                    @{m.name} ({m.modelLabel}) · {compact ? '点击直接进入执行会话' : '单击预览 / 双击进入执行会话'}
                  </title>

                  {/* Active Pulse Halo */}
                  {(isWorking || isActiveSender || isAwaiting) && (
                    <circle
                      r={radius + 8}
                      fill="none"
                      stroke={isAwaiting ? '#f59e0b' : isActiveSender ? '#5686fe' : '#22c55e'}
                      strokeOpacity={0.55}
                      strokeWidth={1.8}
                    >
                      <animate attributeName="r" values={`${radius + 4};${radius + 11};${radius + 4}`} dur="2s" repeatCount="indefinite" />
                      <animate attributeName="stroke-opacity" values="0.7;0.08;0.7" dur="2s" repeatCount="indefinite" />
                    </circle>
                  )}

                  {/* Outer Orbit Ring for Coordinator */}
                  {m.role === 'coordinator' && (
                    <circle
                      r={radius + 6}
                      fill="none"
                      stroke="#5686fe"
                      strokeOpacity={0.45}
                      strokeWidth={1.2}
                      strokeDasharray="3 4"
                    />
                  )}

                  {/* Node Geometric Body by Role */}
                  {m.role === 'squad_lead' ? (
                    <polygon
                      points={hexPolygonPoints(radius)}
                      fill="var(--sw-surface)"
                      stroke={strokeColor}
                      strokeWidth={isSelected || isHovered ? 2.6 : 2}
                      strokeDasharray={isHibernated || isPausedQuota ? '4 3' : undefined}
                    />
                  ) : m.role === 'verifier' ? (
                    <polygon
                      points={diamondPolygonPoints(radius)}
                      fill="var(--sw-surface)"
                      stroke={strokeColor}
                      strokeWidth={isSelected || isHovered ? 2.6 : 2}
                      strokeDasharray={isHibernated || isPausedQuota ? '4 3' : undefined}
                    />
                  ) : (
                    <circle
                      r={radius}
                      fill={m.role === 'coordinator' ? 'color-mix(in srgb, #5686fe 22%, var(--sw-surface))' : 'var(--sw-surface)'}
                      stroke={strokeColor}
                      strokeWidth={isSelected || isHovered ? 2.8 : 2.1}
                      strokeDasharray={isHibernated || isPausedQuota ? '4 3' : undefined}
                    />
                  )}

                  {/* Squad Lead Depth Badge (L1 / L2 / L3...) */}
                  {squadLed && (
                    <g transform={`translate(${(radius * 0.78).toFixed(1)}, ${(-radius * 0.78).toFixed(1)})`}>
                      <rect x={-11} y={-7} width={22} height={14} rx={7} fill={orbitalData.memberSectorColor[m.name] ?? '#5686fe'} />
                      <text y={3.2} textAnchor="middle" fill="#ffffff" fontSize={8.5} fontWeight={700}>
                        L{squadLed.depth}
                      </text>
                    </g>
                  )}

                  {/* Center Engine Tag */}
                  <text
                    y={3.8}
                    textAnchor="middle"
                    fill="var(--sw-text)"
                    fontSize={radius > 20 ? 10 : 8.8}
                    fontWeight={700}
                    fontFamily="ui-monospace, Consolas, monospace"
                  >
                    {isPausedQuota ? '!' : isAwaiting ? 'ASK' : BACKEND_SHORT[m.backend]}
                  </text>

                  {/* Node Name & Model Labels (density-adaptive!) */}
                  {showFullLabel && (
                    <>
                      <text
                        y={radius + 14}
                        textAnchor="middle"
                        fill="var(--sw-text)"
                        fontSize={isDense ? 10 : 11}
                        fontWeight={600}
                      >
                        {m.name}
                      </text>
                      {(!isDense || isHovered || isSelected) && (
                        <text y={radius + 26} textAnchor="middle" fill="var(--sw-text-muted)" fontSize={9.2}>
                          {m.role === 'coordinator' ? '总控架构师 (+2)' : m.modelLabel.slice(0, 18)}
                        </text>
                      )}
                    </>
                  )}
                </g>
              )
            })}
          </g>
        </svg>

        {/* Subtle Bottom-Left Hint Chip */}
        <div className="dsh-swarm-graph-hint">
          {compact
            ? '点击任意节点进入执行会话 · 滚轮缩放'
            : '单击预览 · 双击节点直达执行会话 · 滚轮缩放'}
        </div>

        {/* Selected Node Floating Inspector (DSH Theme-Aligned) */}
        {selectedMember && (
          <div className="dsh-swarm-graph-inspector">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
              <strong style={{ fontSize: 13 }}>@{selectedMember.name}</strong>
              <button type="button" className="dsh-swarm-btn dsh-swarm-btn-sm" onClick={() => setSelectedName(null)}>
                ×
              </button>
            </div>
            <div style={{ color: 'var(--sw-text-muted)', fontSize: 11.5 }}>
              角色：{selectedMember.role}
              {squadByLead.get(selectedMember.name) ? ` (L${squadByLead.get(selectedMember.name)!.depth})` : ''} · 引擎：{selectedMember.backend}
            </div>
            <div style={{ color: 'var(--sw-text)', fontSize: 11.5 }}>模型：{selectedMember.modelLabel}</div>
            <div style={{ color: 'var(--sw-text-muted)', fontSize: 11.5 }}>
              状态：{selectedMember.state} · 回合 {selectedMember.turns} · ${(selectedMember.estimatedCostUsd || 0).toFixed(4)}
            </div>
            {selectedMember.workspace.branch && (
              <div className="dsh-swarm-mono" style={{ color: 'var(--sw-accent)', fontSize: 11 }}>
                git: {selectedMember.workspace.branch}
              </div>
            )}
            <div style={{ display: 'flex', gap: 6, marginTop: 3 }}>
              {onInspectMember && (
                <button
                  type="button"
                  className="dsh-swarm-btn dsh-swarm-btn-sm dsh-swarm-btn-primary"
                  style={{ flex: 1 }}
                  onClick={() => onInspectMember(selectedMember.name)}
                >
                  进入执行会话 →
                </button>
              )}
              {onJumpToChannel && selectedMember.channels[0] && (
                <button
                  type="button"
                  className="dsh-swarm-btn dsh-swarm-btn-sm"
                  onClick={() => onJumpToChannel(selectedMember.channels[0]!)}
                >
                  #{selectedMember.channels[0]}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Live Replay Caption Ticker */}
      {activePost && (
        <div className="dsh-swarm-graph-ticker">
          <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            <strong style={{ marginRight: 6 }}>#{activePost.seq}</strong>
            <span style={{ color: 'var(--sw-accent)', marginRight: 6 }}>@{activePost.author}</span>
            <span style={{ opacity: 0.7, marginRight: 6 }}>in #{activePost.channel}:</span>
            <span>{activePost.text.replace(/\s+/g, ' ').slice(0, 110)}</span>
          </div>
          <span className="dsh-swarm-mono" style={{ fontSize: 11, opacity: 0.72, flexShrink: 0 }}>
            {new Date(activePost.createdAt).toLocaleTimeString()}
          </span>
        </div>
      )}

      {/* Chronological Timeline Replay Controls */}
      <div className="dsh-swarm-graph-replay">
        <button
          type="button"
          className="dsh-swarm-btn dsh-swarm-btn-sm dsh-swarm-btn-primary"
          onClick={togglePlay}
          disabled={posts.length <= 1}
        >
          {isPlaying ? '⏸ 暂停' : '▶ 有机生长回放'}
        </button>

        <div style={{ display: 'flex', gap: 4 }}>
          {([0.5, 1, 2] as const).map((s) => (
            <button
              key={s}
              type="button"
              className={`dsh-swarm-btn dsh-swarm-btn-sm ${speed === s ? 'dsh-swarm-btn-primary' : ''}`}
              onClick={() => setSpeed(s)}
            >
              {s}x
            </button>
          ))}
        </div>

        <input
          type="range"
          className="dsh-swarm-scrubber"
          min={0}
          max={Math.max(0, posts.length - 1)}
          value={Math.min(replayIndex, Math.max(0, posts.length - 1))}
          onChange={(e) => {
            setIsPlaying(false)
            setReplayIndex(Number(e.target.value))
          }}
          disabled={posts.length <= 1}
        />

        <span className="dsh-swarm-mono" style={{ fontSize: 11.2, color: 'var(--sw-text-muted)', minWidth: 66, textAlign: 'right' }}>
          {posts.length > 0 ? `#${posts[Math.min(replayIndex, posts.length - 1)]?.seq ?? 0}/${posts.length}` : '0 消息'}
        </span>
      </div>
    </div>
  )
}
