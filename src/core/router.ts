/**
 * Two-stage decoupled Swarm Pareto Router:
 *   Stage 1 (Difficulty Tiering):
 *     - Optional local 4B semantic-anchor decision router (`/v1/systemone`, ~0.8s, $0 routing cost)
 *     - 60s route cache + 30s failure cooldown + automatic deterministic rule fallback when no 4B router is configured
 *   Stage 2 (Pareto Model Selection):
 *     - Static capability priors + Bayesian Online EMA quality calibration ([-6, +6] bounded)
 *     - Standardized USD cost penalty + Coding Plan / healthy quota preference
 *     - Per-provider concurrency bucket spillover + MT flagship enforcement + bidirectional vertical filter
 */
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  SwarmBackendKind,
  SwarmMemberRole,
  SwarmModelOption,
  SwarmModelProfile,
  SwarmRouterStatus,
  SwarmRoutingDecision,
  SwarmRoutingSource,
  SwarmRoutingTier,
} from '../shared/types.ts'

export const SYSTEMONE_TIER_OPTIONS: readonly string[] = [
  'fast: simple edits, unit tests, documentation, boilerplate, small isolated fixes',
  'balanced: medium multi-file implementation or standard feature development',
  'reasoning: complex algorithms, concurrency or deadlock debugging, strict code/security audit',
  'architect: global system architecture, cross-module contracts, RFC design, large refactors',
  'vision_qa: screenshot visual inspection, UI layout verification, canvas/WebGL rendering QA',
]

const FAST_RE = /(?:^|[-_/.])(flashx?|highspeed|ultrafast|fast|lite|mini|haiku|hydrogen|luna|spark|turbo|speed)(?:$|[-_/.])/i
const ARCHITECT_RE =
  /(?:^|[-_/.])(opus|claude-fable|gemini-4-(?:carbon|argon|neon)|gemini-(?:2\.5|[3-9])(?:\.\d+)?-pro|gpt-[5-9](?:\.\d+)?(?:-(?:astra|sol|codex|pro))?(?!-mini|-fast|-ultrafast|-luna)|qwen(?:3\.8|[4-9])(?:\.\d+)?-max|glm-(?:4\.7|[5-9](?:\.\d+)?)(?!-fast|-flash|-highspeed|-air)|deepseek-(?:v[4-9]-pro|reasoner)|(?:kimi-)?k[3-9](?:\.\d+)?-pro(?!-highspeed)|grok-[4-9](?:\.\d+)?(?!-fast|-mini))(?:$|[-_/.])/i
const REASONING_RE =
  /(?:^|[-_/.])(sonnet|terra|deepseek-r[1-9]|reasoner|o[3-9]|kimi-k[2-9]|k[3-9]\.\d+-pro|glm-5\.(?:3|4)-fast|glm-5\.3|doubao-seed|coder-plus|mimo)(?:$|[-_/.])/i
const VISION_RE = /(gemini-|claude-|gpt-[4-9]|glm-(?:4\.6v|5\.[3-9](?!-highspeed))|qwen[3-9]|kimi-k[2-9]|k[3-9]\.\d+-pro|deepseek-(?:v4|flash)|doubao-seed|grok-[4-9])/i
const EXCLUDED_VERTICAL_RE = /(?:^|[-_.])(legal)(?:$|[-_.])/i

const MT_FLAGSHIP_RE =
  /(?:^|[-_/.])(gemini-4-(?:carbon|argon|neon)|gemini-(?:2\.5|[3-9])(?:\.\d+)?-pro|claude-opus|claude-fable|claude-sonnet|gpt-[5-9](?:\.\d+)?(?:-(?:astra|sol|codex|pro))?(?!-mini|-fast|-ultrafast|-luna)|o[3-9](?!-mini)|deepseek-(?:v[4-9]-pro|r[1-9]|reasoner)|(?:kimi-)?k[3-9](?:\.\d+)?(?:-pro)?(?!-highspeed|-turbo)|qwen(?:3\.8|[4-9])(?:\.\d+)?-max|glm-(?:4\.7|5\.[3-9])(?!-fast|-flash|-highspeed|-air)|grok-[4-9](?:\.\d+)?(?!-fast|-mini))(?:$|[-_.])/i

type NormalizedRates = { input: number; output: number; cacheRead: number }

const MODEL_RATES: ReadonlyArray<{ pattern: RegExp; rates: NormalizedRates; codingScore: number; speed: number }> = [
  { pattern: /claude-opus|claude-fable/i, rates: { input: 15.0, output: 75.0, cacheRead: 1.5 }, codingScore: 64, speed: 60 },
  { pattern: /claude.*sonnet/i, rates: { input: 3.0, output: 15.0, cacheRead: 0.3 }, codingScore: 60, speed: 82 },
  { pattern: /claude.*haiku/i, rates: { input: 0.8, output: 4.0, cacheRead: 0.08 }, codingScore: 47, speed: 135 },
  { pattern: /gemini-4-carbon/i, rates: { input: 3.5, output: 18.0, cacheRead: 0.35 }, codingScore: 64, speed: 78 },
  { pattern: /gemini-4-(?:argon|neon)|gemini-.*pro/i, rates: { input: 2.5, output: 15.0, cacheRead: 0.25 }, codingScore: 62, speed: 90 },
  { pattern: /gemini-4-hydrogen|gemini.*flash|gemini.*lite/i, rates: { input: 0.3, output: 1.2, cacheRead: 0.03 }, codingScore: 49, speed: 170 },
  { pattern: /gpt-6(?:\.\d+)?-astra|gpt-[5-9](?:\.\d+)?-codex/i, rates: { input: 5.0, output: 20.0, cacheRead: 0.5 }, codingScore: 64, speed: 76 },
  { pattern: /gpt-6(?:\.\d+)?-sol|gpt-[5-9](?:\.\d+)?(?!-mini|-fast|-luna|-terra)|o[3-9](?!-mini)/i, rates: { input: 3.0, output: 12.0, cacheRead: 0.3 }, codingScore: 60, speed: 90 },
  { pattern: /gpt-6(?:\.\d+)?-terra/i, rates: { input: 1.5, output: 6.0, cacheRead: 0.15 }, codingScore: 55, speed: 115 },
  { pattern: /gpt.*(?:luna|mini|fast|ultrafast)/i, rates: { input: 0.4, output: 1.6, cacheRead: 0.04 }, codingScore: 48, speed: 150 },
  { pattern: /glm-(?:5\.4|4\.7)(?!-fast|-air|-flash)/i, rates: { input: 1.2, output: 4.8, cacheRead: 0.15 }, codingScore: 59, speed: 95 },
  { pattern: /glm-(?:4\.5-air|5\.[3-9]-.*(?:flash|highspeed|fast))/i, rates: { input: 0.15, output: 0.6, cacheRead: 0.02 }, codingScore: 48, speed: 175 },
  { pattern: /deepseek-(?:v[4-9]-pro|r[1-9]|reasoner)/i, rates: { input: 0.55, output: 2.19, cacheRead: 0.14 }, codingScore: 60, speed: 92 },
  { pattern: /deepseek.*(?:flash|chat|v3)/i, rates: { input: 0.25, output: 1.0, cacheRead: 0.06 }, codingScore: 51, speed: 145 },
  { pattern: /(?:kimi-)?k3(?:\.\d+)?-pro(?!-highspeed)|kimi-k[2-9]/i, rates: { input: 0.8, output: 3.2, cacheRead: 0.1 }, codingScore: 59, speed: 96 },
  { pattern: /qwen(?:4|3\.8)-max|qwen3-coder/i, rates: { input: 1.2, output: 4.8, cacheRead: 0.15 }, codingScore: 59, speed: 96 },
  { pattern: /grok-[4-9]/i, rates: { input: 2.0, output: 10.0, cacheRead: 0.2 }, codingScore: 58, speed: 105 },
  { pattern: /qwen|doubao|mimo/i, rates: { input: 0.4, output: 1.6, cacheRead: 0.06 }, codingScore: 49, speed: 130 },
]

const TIER_DEFAULTS: Record<SwarmRoutingTier, { rates: NormalizedRates; codingScore: number; speed: number; floor: number }> = {
  architect: { rates: { input: 2.5, output: 12.0, cacheRead: 0.25 }, codingScore: 55, speed: 75, floor: 53 },
  reasoning: { rates: { input: 1.8, output: 8.0, cacheRead: 0.18 }, codingScore: 51, speed: 85, floor: 48 },
  balanced: { rates: { input: 0.9, output: 3.6, cacheRead: 0.09 }, codingScore: 47, speed: 110, floor: 43 },
  fast: { rates: { input: 0.2, output: 0.8, cacheRead: 0.02 }, codingScore: 43, speed: 150, floor: 39 },
  vision_qa: { rates: { input: 1.0, output: 4.0, cacheRead: 0.1 }, codingScore: 46, speed: 100, floor: 41 },
}

export function isExcludedModel(modelId: string, label?: string): boolean {
  const part = modelId.includes('/') ? modelId.slice(modelId.lastIndexOf('/') + 1) : modelId
  if (EXCLUDED_VERTICAL_RE.test(part)) return true
  if (label && EXCLUDED_VERTICAL_RE.test(label)) return true
  return false
}

export function isFlagshipModel(modelId: string): boolean {
  if (isExcludedModel(modelId)) return false
  const part = modelId.includes('/') ? modelId.slice(modelId.lastIndexOf('/') + 1) : modelId
  if (FAST_RE.test(part)) return false
  return MT_FLAGSHIP_RE.test(part)
}

export function classifyModel(input: {
  backend: SwarmBackendKind
  modelId: string
  codingPlan?: boolean
  vision?: boolean
  efforts?: readonly string[]
}): SwarmModelProfile {
  const lower = input.modelId.toLowerCase()
  const hasHighThink = (input.efforts ?? []).some((e) => e === 'max' || e === 'xhigh' || e === 'high')

  let tier: SwarmRoutingTier = 'balanced'
  if (ARCHITECT_RE.test(lower)) tier = 'architect'
  else if (FAST_RE.test(lower)) tier = 'fast'
  else if (REASONING_RE.test(lower) || hasHighThink) tier = 'reasoning'

  const vision = Boolean(input.vision || input.backend === 'antigravity' || VISION_RE.test(lower))
  const codingPlan = Boolean(input.codingPlan || /coding-plan/i.test(lower))

  const strengths: string[] = []
  if (tier === 'architect') strengths.push('系统架构', '跨模块契约')
  else if (tier === 'reasoning') strengths.push('深度推理', '严格审计')
  else if (tier === 'fast') strengths.push('极速编码', '高吞吐单测')
  else strengths.push('均衡全栈')
  if (vision) strengths.push('视觉评审')
  if (codingPlan) strengths.push('Coding Plan 套餐')

  const bestForMap: Record<SwarmRoutingTier, string> = {
    architect: '全局架构设计、接口契约规划与小组长统筹',
    reasoning: '复杂算法、并发排障与异构代码审查',
    balanced: '多文件功能开发与模块集成',
    fast: '高频代码编写、单元测试与批量分片',
    vision_qa: '实屏视觉走查、页面布局与渲染验收',
  }

  return { tier, vision, codingPlan, strengths, bestFor: bestForMap[tier] }
}

export function estimateCostUsd(input: {
  modelId: string
  tier: SwarmRoutingTier
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
}): number {
  const matched = MODEL_RATES.find((r) => r.pattern.test(input.modelId))
  const rates = matched?.rates ?? TIER_DEFAULTS[input.tier].rates
  const cache = Math.min(Math.max(0, input.cacheReadTokens ?? 0), Math.max(0, input.inputTokens))
  const uncached = Math.max(0, input.inputTokens - cache)
  const cost = (uncached * rates.input + cache * rates.cacheRead + Math.max(0, input.outputTokens) * rates.output) / 1_000_000
  return Math.round(cost * 1_000_000) / 1_000_000
}

export function bucketForOption(opt: Pick<SwarmModelOption, 'backend' | 'providerId'>): string {
  return `${opt.backend}:${opt.providerId || 'default'}`
}

export function bucketSoftCap(bucket: string): number {
  if (bucket.startsWith('dsh-in-process:')) return 8
  if (bucket.startsWith('zcode:')) return 8
  if (bucket.startsWith('antigravity:')) return 6
  if (bucket.startsWith('claude-code:') || bucket.startsWith('codex:')) return 6
  return 5
}

export interface OnlineEmaEntry {
  samples: number
  successEma: number
  scoreDelta: number
  avgDurationMs: number | null
}

/** Bayesian Online EMA quality calibrator bounded to [-6, +6] points. */
export class OnlineModelCalibrator {
  private readonly stats = new Map<string, OnlineEmaEntry>()

  recordOutcome(target: string, ok: boolean, durationMs?: number | null): OnlineEmaEntry {
    const prev = this.stats.get(target) ?? { samples: 0, successEma: 0.85, scoreDelta: 0, avgDurationMs: null }
    const alpha = prev.samples < 5 ? 0.35 : 0.18
    const successEma = prev.successEma * (1 - alpha) + (ok ? 1 : 0) * alpha
    const rawDelta = (successEma - 0.82) * 16
    const scoreDelta = Math.max(-6, Math.min(6, Math.round(rawDelta * 10) / 10))
    const avgDurationMs =
      typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0
        ? prev.avgDurationMs === null
          ? durationMs
          : Math.round(prev.avgDurationMs * (1 - alpha) + durationMs * alpha)
        : prev.avgDurationMs
    const next: OnlineEmaEntry = {
      samples: prev.samples + 1,
      successEma: Math.round(successEma * 1000) / 1000,
      scoreDelta,
      avgDurationMs,
    }
    this.stats.set(target, next)
    return next
  }

  getDelta(target: string): number {
    return this.stats.get(target)?.scoreDelta ?? 0
  }

  snapshot(): Record<string, OnlineEmaEntry> {
    return Object.fromEntries(this.stats.entries())
  }
}

export function heuristicTierForTask(input: {
  task: string
  role?: SwarmMemberRole
  requiresVision?: boolean
  estimatedFiles?: number
}): SwarmRoutingTier {
  if (input.requiresVision) return 'vision_qa'
  const t = input.task.toLowerCase()
  if (/(screenshot|visual|ui layout|css|pixel|playwright|页面|截图|视觉|渲染)/i.test(t)) return 'vision_qa'
  if (input.role === 'squad_lead' || input.role === 'coordinator') return 'architect'
  if (/(architecture|rfc|contract|schema design|refactor entire|架构|契约|全局重构)/i.test(t)) return 'architect'
  if (/(deadlock|race condition|security|proof|algorithm|audit|review|verifier|并发|死锁|审计|算法|证明|审查)/i.test(t)) return 'reasoning'
  if (input.role === 'verifier') return 'reasoning'
  if ((input.estimatedFiles ?? 0) >= 6) return 'balanced'
  if (/(unit test|typo|readme|doc|boilerplate|format|lint|单测|文档|注释|小改)/i.test(t)) return 'fast'
  return 'balanced'
}

function normalizeEndpoint(raw: string): string {
  const s = raw.trim().replace(/\/+$/, '')
  if (!s) return ''
  return /\/v1\/systemone$/i.test(s) ? s : `${s}/v1/systemone`
}

export function readConfiguredRouterEndpoints(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
  const fromEnv = (env.DSH_SWARM_ROUTER_URL || env.SWARM_ROUTER_URL || '')
    .split(/[\s,;]+/)
    .map(normalizeEndpoint)
    .filter(Boolean)
  if (fromEnv.length > 0) return fromEnv

  const cfgPath = path.join(home, '.dsh', 'swarm-router.json')
  if (existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) as { endpoint?: string; endpoints?: string[] }
      const list = parsed.endpoints ?? (parsed.endpoint ? [parsed.endpoint] : [])
      return list.map(normalizeEndpoint).filter(Boolean)
    } catch {
      return []
    }
  }
  return []
}

export interface RouterOptions {
  endpoints?: string[]
  timeoutMs?: number
  cooldownMs?: number
  cacheTtlMs?: number
  fetchFn?: typeof fetch
  now?: () => number
}

export class SwarmRouter {
  private readonly endpoints: string[]
  private readonly timeoutMs: number
  private readonly cooldownMs: number
  private readonly cacheTtlMs: number
  private readonly fetchFn: typeof fetch
  private readonly now: () => number
  private readonly calibrator = new OnlineModelCalibrator()
  private readonly routeCache = new Map<string, { tier: SwarmRoutingTier; confidence: number; expiresAt: number }>()
  private readonly quotaCooldowns = new Map<string, number>()

  private activeEndpoint: string | null = null
  private lastLatencyMs: number | null = null
  private cooldownUntil: number | null = null
  private lastError: string | null = null

  constructor(options: RouterOptions = {}) {
    this.endpoints = (options.endpoints ?? readConfiguredRouterEndpoints()).map(normalizeEndpoint).filter(Boolean)
    this.timeoutMs = options.timeoutMs ?? 4_000
    this.cooldownMs = options.cooldownMs ?? 30_000
    this.cacheTtlMs = options.cacheTtlMs ?? 60_000
    this.fetchFn = options.fetchFn ?? fetch
    this.now = options.now ?? Date.now
  }

  recordOutcome(target: string, ok: boolean, durationMs?: number | null): OnlineEmaEntry {
    return this.calibrator.recordOutcome(target, ok, durationMs)
  }

  recordQuotaExhausted(target: string, cooldownMs = 300_000): void {
    this.quotaCooldowns.set(target, this.now() + cooldownMs)
  }

  isTargetQuotaExhausted(target: string): boolean {
    const until = this.quotaCooldowns.get(target)
    if (until === undefined) return false
    if (until <= this.now()) {
      this.quotaCooldowns.delete(target)
      return false
    }
    return true
  }

  calibrationSnapshot(): Record<string, OnlineEmaEntry> {
    return this.calibrator.snapshot()
  }

  status(): SwarmRouterStatus {
    const now = this.now()
    const inCooldown = this.cooldownUntil !== null && now < this.cooldownUntil
    return {
      configured: this.endpoints.length > 0,
      endpoints: [...this.endpoints],
      activeEndpoint: this.activeEndpoint ?? this.endpoints[0] ?? null,
      healthy: this.endpoints.length > 0 && !inCooldown && this.lastError === null,
      lastLatencyMs: this.lastLatencyMs,
      cooldownUntil: inCooldown ? this.cooldownUntil : null,
      lastError: this.lastError,
    }
  }

  async route(input: {
    task: string
    models: readonly SwarmModelOption[]
    role?: SwarmMemberRole
    requiresVision?: boolean
    estimatedFiles?: number
    escalated?: boolean
    failover?: boolean
    activeByBucket?: Readonly<Record<string, number>>
    excludeTargets?: readonly string[]
    allowedBackends?: readonly SwarmBackendKind[] | null
    /** Optional role-pinned target (e.g. L0 Coordinator or L1/L2+ Squad Lead locked to a specific flagship model). */
    pinnedTarget?: string | null
  }): Promise<SwarmRoutingDecision> {
    const startMs = this.now()
    const excluded = new Set(input.excludeTargets ?? [])

    if (input.pinnedTarget && input.pinnedTarget.trim()) {
      const pin = input.pinnedTarget.trim()
      const exact = input.models.find(
        (m) => (m.target === pin || m.modelId === pin) && !excluded.has(m.target) && !this.isTargetQuotaExhausted(m.target),
      )
      if (exact) {
        const tier: SwarmRoutingTier = input.requiresVision ? 'vision_qa' : 'architect'
        const roleLabel = input.role === 'coordinator' ? '总控 (L0)' : '各级 MT 主管'
        return {
          tier,
          source: input.failover ? 'failover' : 'explicit',
          confidence: 1.0,
          target: exact.target,
          backend: exact.backend,
          providerId: exact.providerId,
          modelId: exact.modelId,
          modelLabel: exact.modelLabel,
          effort: defaultEffortForTier(tier, exact.efforts, Boolean(input.escalated)),
          bucket: bucketForOption(exact),
          latencyMs: Math.max(1, this.now() - startMs),
          reason: `策略锁定：${roleLabel}固定使用 ${exact.modelLabel}`,
        }
      }
      const pinBackend = pin.includes('::') ? (pin.split('::')[0] as SwarmBackendKind) : null
      if (pinBackend) {
        const sibling = input.models.find(
          (m) =>
            m.backend === pinBackend &&
            isFlagshipModel(m.modelId) &&
            !excluded.has(m.target) &&
            !this.isTargetQuotaExhausted(m.target),
        )
        if (sibling) {
          const tier: SwarmRoutingTier = input.requiresVision ? 'vision_qa' : 'architect'
          return {
            tier,
            source: 'failover',
            confidence: 0.95,
            target: sibling.target,
            backend: sibling.backend,
            providerId: sibling.providerId,
            modelId: sibling.modelId,
            modelLabel: sibling.modelLabel,
            effort: defaultEffortForTier(tier, sibling.efforts, true),
            bucket: bucketForOption(sibling),
            latencyMs: Math.max(1, this.now() - startMs),
            reason: `策略锁定同厂商备选旗舰 (${sibling.modelLabel})`,
          }
        }
      }
    }

    // Stage 1: Tier classification (local 4B with 60s cache + 30s cooldown, or deterministic heuristic fallback)
    let tier: SwarmRoutingTier
    let confidence = 0.85
    let source: SwarmRoutingSource = 'pareto-fallback'
    let reason = '内置确定性规则定档'

    if (input.requiresVision) {
      tier = 'vision_qa'
      confidence = 1.0
      reason = '显式要求视觉能力'
    } else if (input.role === 'squad_lead') {
      tier = 'architect'
      confidence = 1.0
      reason = '小组长 MT 锁定旗舰档位'
    } else {
      const localRes = await this.queryLocal4b(input.task)
      if (localRes) {
        tier = localRes.tier
        confidence = localRes.confidence
        source = 'local-4b'
        reason = `本地 4B 语义锚点路由 (置信度 ${Math.round(confidence * 100)}%)`
      } else {
        tier = heuristicTierForTask(input)
        confidence = 0.82
        reason = '离线规则兜底定档'
      }
    }

    if (input.escalated) {
      tier = escalateTier(tier)
      source = 'escalation'
      reason += ' · 失败升档'
    }
    if (input.failover) {
      source = 'failover'
      reason += ' · 429 额度熔断换路'
    }

    // Stage 2: Pareto selection across healthy models (respecting strict allowedBackends policy!)
    const allowedSet =
      Array.isArray(input.allowedBackends) && input.allowedBackends.length > 0
        ? new Set<SwarmBackendKind>(input.allowedBackends)
        : null
    const scopedModels = allowedSet ? input.models.filter((m) => allowedSet.has(m.backend)) : input.models
    if (scopedModels.length === 0) {
      const hint = allowedSet ? `（当前路由策略仅允许引擎：${[...allowedSet].join(', ')}）` : ''
      throw new Error(`没有可用的健康模型${hint}，请先在「接入与额度」检查对应引擎是否已安装并就绪。`)
    }

    let candidates = scopedModels.filter(
      (m) => !isExcludedModel(m.modelId, m.modelLabel) && !excluded.has(m.target) && !this.isTargetQuotaExhausted(m.target),
    )
    if (candidates.length === 0) {
      candidates = scopedModels.filter((m) => !isExcludedModel(m.modelId, m.modelLabel) && !excluded.has(m.target))
    }
    if (candidates.length === 0) {
      candidates = scopedModels.filter((m) => !isExcludedModel(m.modelId, m.modelLabel))
    }
    if (candidates.length === 0) {
      throw new Error('没有可用的健康模型，请先在「接入与额度」中配置至少一个 LLM 提供商或外部 Coding Pilot。')
    }

    const healthy = candidates.filter((m) => m.quota.state !== 'exhausted')
    const pool = healthy.length > 0 ? healthy : candidates

    const isLeadership = input.role === 'squad_lead' || input.role === 'coordinator'
    const flagshipPool = isLeadership ? pool.filter((m) => isFlagshipModel(m.modelId)) : []
    const evalPool = flagshipPool.length > 0 ? flagshipPool : pool

    const floor = TIER_DEFAULTS[tier].floor + (input.escalated ? 4 : 0)
    const scored = evalPool
      .map((opt) => {
        const matched = MODEL_RATES.find((r) => r.pattern.test(opt.modelId))
        const baseScore = matched?.codingScore ?? TIER_DEFAULTS[opt.profile.tier].codingScore
        const speed = matched?.speed ?? TIER_DEFAULTS[opt.profile.tier].speed
        const emaDelta = this.calibrator.getDelta(opt.target)
        const effectiveCap = baseScore + emaDelta
        const capGap = effectiveCap - floor
        const capUtility = capGap >= 0 ? Math.min(capGap, 8) * 2.2 : capGap * 4.5

        const unitCost = estimateCostUsd({
          modelId: opt.modelId,
          tier: opt.profile.tier,
          inputTokens: 750_000,
          outputTokens: 250_000,
          cacheReadTokens: 250_000,
        })
        const costWeight = tier === 'fast' ? 16 : tier === 'balanced' ? 12 : tier === 'vision_qa' ? 11 : 6
        const speedWeight = tier === 'fast' ? 9 : tier === 'balanced' ? 6 : 3
        const costPenalty = Math.log1p(Math.max(0, unitCost)) * costWeight
        const speedBonus = Math.log2(Math.max(16, speed) / 32) * speedWeight

        let score = capUtility - costPenalty + speedBonus
        if (tier === 'vision_qa' && opt.profile.vision) score += 36
        else if (opt.profile.tier === tier) score += 24
        if (opt.profile.codingPlan && opt.quota.state !== 'tight') score += 16
        if (opt.quota.state === 'ok' || opt.quota.state === 'provider') score += 10
        else if (opt.quota.state === 'tight') score -= 24
        if (input.role === 'verifier' && opt.readOnlySupported) score += 8

        const bucket = bucketForOption(opt)
        const softCap = bucketSoftCap(bucket)
        const activeLoad = input.activeByBucket?.[bucket] ?? 0
        score -= (activeLoad / Math.max(1, softCap)) * 28

        return { opt, bucket, score }
      })
      .sort((a, b) => b.score - a.score)

    const winner = scored[0]!
    const effort = defaultEffortForTier(tier, winner.opt.efforts, Boolean(input.escalated))
    const latencyMs = Math.max(1, this.now() - startMs)

    return {
      tier,
      source,
      confidence,
      target: winner.opt.target,
      backend: winner.opt.backend,
      providerId: winner.opt.providerId,
      modelId: winner.opt.modelId,
      modelLabel: winner.opt.modelLabel,
      effort,
      bucket: winner.bucket,
      latencyMs,
      reason,
    }
  }

  private async queryLocal4b(task: string): Promise<{ tier: SwarmRoutingTier; confidence: number } | null> {
    if (this.endpoints.length === 0) return null
    const now = this.now()
    if (this.cooldownUntil !== null && now < this.cooldownUntil) return null

    const cacheKey = task.trim().slice(0, 240)
    const cached = this.routeCache.get(cacheKey)
    if (cached && cached.expiresAt > now) {
      return { tier: cached.tier, confidence: cached.confidence }
    }

    for (const endpoint of this.endpoints) {
      const t0 = this.now()
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), this.timeoutMs)
      try {
        const resp = await this.fetchFn(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: ac.signal,
          body: JSON.stringify({
            instructions: 'Choose the most cost-effective model tier for this coding swarm subtask.',
            input: task.slice(0, 1200),
            options: SYSTEMONE_TIER_OPTIONS,
          }),
        })
        clearTimeout(timer)
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
        const json = (await resp.json()) as {
          choice?: string
          tier?: string
          label?: string
          option?: string
          confidence?: number
          probabilities?: Record<string, number>
        }
        const parsed = parseLocal4bChoice({ ...json, choice: json.choice ?? json.tier })
        if (parsed) {
          this.activeEndpoint = endpoint
          this.lastLatencyMs = Math.max(1, this.now() - t0)
          this.lastError = null
          this.cooldownUntil = null
          this.routeCache.set(cacheKey, { ...parsed, expiresAt: this.now() + this.cacheTtlMs })
          return parsed
        }
      } catch (err) {
        clearTimeout(timer)
        this.lastError = err instanceof Error ? err.message : String(err)
      }
    }

    this.cooldownUntil = this.now() + this.cooldownMs
    return null
  }
}

function parseLocal4bChoice(json: {
  choice?: string
  label?: string
  option?: string
  confidence?: number
  probabilities?: Record<string, number>
}): { tier: SwarmRoutingTier; confidence: number } | null {
  const raw = (json.choice ?? json.label ?? json.option ?? '').trim().toLowerCase()
  const key = raw.split(/[:\s]/)[0] as SwarmRoutingTier
  const valid: SwarmRoutingTier[] = ['fast', 'balanced', 'reasoning', 'architect', 'vision_qa']
  if (valid.includes(key)) {
    const conf = typeof json.confidence === 'number' && Number.isFinite(json.confidence) ? json.confidence : 0.9
    return { tier: key, confidence: conf }
  }
  if (json.probabilities) {
    let bestTier: SwarmRoutingTier | null = null
    let bestP = -1
    for (const [k, p] of Object.entries(json.probabilities)) {
      const tk = k.trim().toLowerCase().split(/[:\s]/)[0] as SwarmRoutingTier
      if (valid.includes(tk) && typeof p === 'number' && p > bestP) {
        bestP = p
        bestTier = tk
      }
    }
    if (bestTier) return { tier: bestTier, confidence: Math.max(0, Math.min(1, bestP)) }
  }
  return null
}

function escalateTier(tier: SwarmRoutingTier): SwarmRoutingTier {
  if (tier === 'fast') return 'balanced'
  if (tier === 'balanced') return 'reasoning'
  if (tier === 'reasoning') return 'architect'
  return tier
}

function defaultEffortForTier(tier: SwarmRoutingTier, efforts: readonly string[], escalated: boolean): string | null {
  if (efforts.length === 0) return null
  if (escalated || tier === 'architect') {
    return efforts.find((e) => e === 'max' || e === 'xhigh' || e === 'high') ?? efforts[efforts.length - 1] ?? null
  }
  if (tier === 'reasoning') {
    return efforts.find((e) => e === 'high' || e === 'medium') ?? efforts[0] ?? null
  }
  if (tier === 'fast') {
    return efforts.find((e) => e === 'low' || e === 'minimal' || e === 'off') ?? efforts[0] ?? null
  }
  return efforts.find((e) => e === 'medium' || e === 'high') ?? efforts[0] ?? null
}
