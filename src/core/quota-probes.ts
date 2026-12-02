/**
 * Multi-Vendor Real Quota Probes + Pace Forecast Engine (`v0.3.0`):
 *  - Claude Code CLI: reads `~/.claude/.credentials.json` (read-only) -> Anthropic OAuth usage API
 *  - OpenAI Codex CLI: reads `~/.codex/auth.json` (read-only) -> ChatGPT/Codex WHAM usage API
 *  - Gemini CLI: reads `~/.gemini/oauth_creds.json` (read-only) -> Code Assist quota summary
 *  - Pace Forecast (`enrichQuotaForecast`): human-readable reset countdown + burn-rate advice
 *
 * Security invariant: strictly read-only on credential files; access tokens live in memory only
 * and are never written back to disk or logged.
 */
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SwarmQuotaForecast, SwarmQuotaInfo } from '../shared/types.ts'

export function formatResetCountdown(resetAt: string | null | undefined, nowMs = Date.now()): string | null {
  if (!resetAt) return null
  const target = Date.parse(resetAt)
  if (!Number.isFinite(target)) return null
  const diffMs = target - nowMs
  if (diffMs <= 0) return '即将重置'
  const totalMin = Math.ceil(diffMs / 60_000)
  const days = Math.floor(totalMin / 1440)
  const hours = Math.floor((totalMin % 1440) / 60)
  const mins = totalMin % 60
  if (days > 0) return `${days}d ${hours}h 后重置`
  if (hours > 0) return `${hours}h ${mins}m 后重置`
  return `${mins}m 后重置`
}

export function computeQuotaForecast(quota: SwarmQuotaInfo, nowMs = Date.now()): SwarmQuotaForecast {
  const used = quota.usedPercent ?? null
  const weekly = quota.weeklyUsedPercent ?? null
  const maxUsed = Math.max(used ?? -1, weekly ?? -1)
  const resetInText = formatResetCountdown(quota.resetAt ?? quota.weeklyResetAt, nowMs)

  if (quota.state === 'exhausted' || maxUsed >= 95) {
    return {
      pace: 'critical',
      resetInText,
      advice: '额度即将耗尽，帕累托路由将自动熔断并切往备用厂商。',
    }
  }
  if (quota.state === 'tight' || maxUsed >= 75) {
    return {
      pace: 'elevated',
      resetInText,
      advice: '消耗偏快，建议仅将旗舰主管留在此通道，Worker 自动溢出至 Coding Plan。',
    }
  }
  if (maxUsed >= 0 || quota.state === 'ok') {
    return {
      pace: 'safe',
      resetInText,
      advice: '额度充裕，可承载并行多小组调度。',
    }
  }
  return { pace: 'unknown', resetInText, advice: null }
}

export function enrichQuota(quota: SwarmQuotaInfo, nowMs = Date.now()): SwarmQuotaInfo {
  return {
    ...quota,
    forecast: computeQuotaForecast(quota, nowMs),
  }
}

/**
 * Read-only Claude Code CLI OAuth usage probe (`~/.claude/.credentials.json`).
 */
export async function probeClaudeCodeQuota(
  home = os.homedir(),
  fetchFn: typeof fetch = fetch,
): Promise<SwarmQuotaInfo> {
  const credPath = path.join(home, '.claude', '.credentials.json')
  if (!existsSync(credPath)) {
    return enrichQuota({
      state: process.env.ANTHROPIC_API_KEY ? 'provider' : 'unknown',
      label: process.env.ANTHROPIC_API_KEY ? 'API Key' : '未检测到本地登录',
    })
  }
  try {
    const raw = JSON.parse(readFileSync(credPath, 'utf8')) as {
      claudeAiOauth?: { accessToken?: string; subscriptionType?: string }
      accessToken?: string
    }
    const token = raw.claudeAiOauth?.accessToken ?? raw.accessToken
    if (!token) return enrichQuota({ state: 'ok', label: '已登录 Claude' })

    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 5_000)
    const resp = await fetchFn('https://api.anthropic.com/api/oauth/usage', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'anthropic-beta': 'oauth-2025-04-20',
      },
      signal: ac.signal,
    })
    clearTimeout(timer)
    if (!resp.ok) {
      return enrichQuota({
        state: 'ok',
        label: raw.claudeAiOauth?.subscriptionType ? `Claude ${raw.claudeAiOauth.subscriptionType}` : 'Claude OAuth',
      })
    }
    const json = (await resp.json()) as {
      five_hour?: { utilization?: number; resets_at?: string }
      seven_day?: { utilization?: number; resets_at?: string }
    }
    const used = typeof json.five_hour?.utilization === 'number' ? Math.round(json.five_hour.utilization) : null
    const weekly = typeof json.seven_day?.utilization === 'number' ? Math.round(json.seven_day.utilization) : null
    const maxUsed = Math.max(used ?? 0, weekly ?? 0)
    const state = maxUsed >= 98 ? 'exhausted' : maxUsed >= 80 ? 'tight' : 'ok'
    return enrichQuota({
      state,
      usedPercent: used,
      weeklyUsedPercent: weekly,
      resetAt: json.five_hour?.resets_at ?? null,
      weeklyResetAt: json.seven_day?.resets_at ?? null,
      label: used !== null ? `5h ${used}%${weekly !== null ? ` · 7d ${weekly}%` : ''}` : 'Claude OAuth',
    })
  } catch {
    return enrichQuota({ state: 'ok', label: 'Claude 已登录' })
  }
}

/**
 * Read-only OpenAI Codex CLI usage probe (`~/.codex/auth.json`).
 */
export async function probeCodexQuota(
  home = os.homedir(),
  fetchFn: typeof fetch = fetch,
): Promise<SwarmQuotaInfo> {
  const authPath = path.join(home, '.codex', 'auth.json')
  if (!existsSync(authPath)) {
    return enrichQuota({
      state: process.env.OPENAI_API_KEY ? 'provider' : 'unknown',
      label: process.env.OPENAI_API_KEY ? 'OpenAI API Key' : '未检测到 codex login',
    })
  }
  try {
    const raw = JSON.parse(readFileSync(authPath, 'utf8')) as {
      tokens?: { access_token?: string; account_id?: string }
      OPENAI_API_KEY?: string
    }
    const token = raw.tokens?.access_token
    if (!token) {
      return enrichQuota({
        state: raw.OPENAI_API_KEY ? 'provider' : 'ok',
        label: raw.OPENAI_API_KEY ? 'OpenAI API Key' : 'Codex 已登录',
      })
    }
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 5_000)
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    }
    if (raw.tokens?.account_id) headers['ChatGPT-Account-Id'] = raw.tokens.account_id

    const resp = await fetchFn('https://chatgpt.com/backend-api/wham/usage', {
      method: 'GET',
      headers,
      signal: ac.signal,
    })
    clearTimeout(timer)
    if (!resp.ok) return enrichQuota({ state: 'ok', label: 'Codex OAuth' })
    const json = (await resp.json()) as {
      rate_limit?: {
        primary_window?: { used_percent?: number; reset_at?: number }
        secondary_window?: { used_percent?: number; reset_at?: number }
      }
    }
    const pw = json.rate_limit?.primary_window
    const sw = json.rate_limit?.secondary_window
    const used = typeof pw?.used_percent === 'number' ? Math.round(pw.used_percent) : null
    const weekly = typeof sw?.used_percent === 'number' ? Math.round(sw.used_percent) : null
    const maxUsed = Math.max(used ?? 0, weekly ?? 0)
    const state = maxUsed >= 98 ? 'exhausted' : maxUsed >= 80 ? 'tight' : 'ok'
    return enrichQuota({
      state,
      usedPercent: used,
      weeklyUsedPercent: weekly,
      resetAt: typeof pw?.reset_at === 'number' ? new Date(pw.reset_at * 1000).toISOString() : null,
      weeklyResetAt: typeof sw?.reset_at === 'number' ? new Date(sw.reset_at * 1000).toISOString() : null,
      label: used !== null ? `5h ${used}%${weekly !== null ? ` · 周 ${weekly}%` : ''}` : 'Codex OAuth',
    })
  } catch {
    return enrichQuota({ state: 'ok', label: 'Codex 已登录' })
  }
}

/**
 * Read-only Gemini CLI OAuth quota probe (`~/.gemini/oauth_creds.json`).
 */
export async function probeGeminiCliQuota(
  home = os.homedir(),
  fetchFn: typeof fetch = fetch,
): Promise<SwarmQuotaInfo> {
  const credPath = path.join(home, '.gemini', 'oauth_creds.json')
  if (!existsSync(credPath)) {
    return enrichQuota({
      state: process.env.GEMINI_API_KEY ? 'provider' : 'unknown',
      label: process.env.GEMINI_API_KEY ? 'Gemini API Key' : '未检测到 Gemini 登录',
    })
  }
  try {
    const raw = JSON.parse(readFileSync(credPath, 'utf8')) as {
      access_token?: string
      expiry_date?: number
    }
    if (!raw.access_token) return enrichQuota({ state: 'ok', label: 'Gemini OAuth' })

    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 5_000)
    const resp = await fetchFn('https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${raw.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
      signal: ac.signal,
    })
    clearTimeout(timer)
    if (!resp.ok) return enrichQuota({ state: 'ok', label: 'Gemini CLI OAuth' })
    const json = (await resp.json()) as {
      buckets?: Array<{ remainingFraction?: number; resetTime?: string; modelId?: string }>
    }
    const buckets = (json.buckets ?? []).filter((b) => typeof b.remainingFraction === 'number')
    if (buckets.length === 0) return enrichQuota({ state: 'ok', label: 'Gemini CLI OAuth' })
    // Take most constrained active bucket as headline
    const minRem = Math.min(...buckets.map((b) => b.remainingFraction ?? 1))
    const used = Math.round((1 - minRem) * 100)
    const earliestReset = buckets.find((b) => b.resetTime)?.resetTime ?? null
    const state = used >= 98 ? 'exhausted' : used >= 80 ? 'tight' : 'ok'
    return enrichQuota({
      state,
      usedPercent: used,
      resetAt: earliestReset,
      label: `日配额 ${used}%`,
    })
  } catch {
    return enrichQuota({ state: 'ok', label: 'Gemini CLI 已登录' })
  }
}
