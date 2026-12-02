/**
 * Multi-vendor Coding Plan & API presets, DSH `llm-pi-ai` patch synthesis, secure key storage,
 * and live quota probes (Antigravity OAuth 5h/weekly + GLM Coding Plan + HTTP endpoint probe).
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { CodingPlanPreset, ConfiguredProvider, SwarmQuotaInfo } from '../shared/types.ts'
import { enrichQuota } from './quota-probes.ts'

export const CODING_PLAN_PRESETS: readonly CodingPlanPreset[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek Official API',
    vendor: 'DeepSeek',
    api: 'openai-completions',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultApiKeyEnv: 'DEEPSEEK_API_KEY',
    description: 'DeepSeek Chat / Reasoner 官方接口，高性价比推理与编码主力',
    defaultModels: [
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', tier: 'reasoning', contextWindow: 131072, efforts: ['medium', 'high'] },
      { id: 'deepseek-chat', name: 'DeepSeek Chat', tier: 'balanced', contextWindow: 131072 },
    ],
  },
  {
    id: 'zhipu-coding-plan',
    name: '智谱 GLM Coding Plan (BigModel / Z.AI)',
    vendor: 'Zhipu AI',
    api: 'openai-completions',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    defaultApiKeyEnv: 'ZHIPU_CODING_API_KEY',
    description: '智谱编程套餐专线，高并发编码与单元测试首选（支持 5h/周额度直读）',
    defaultModels: [
      { id: 'glm-4.7', name: 'GLM-4.7', tier: 'architect', vision: true, contextWindow: 200000, efforts: ['low', 'high', 'max'] },
      { id: 'glm-4.5-air', name: 'GLM-4.5 Air', tier: 'fast', contextWindow: 131072 },
    ],
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude API',
    vendor: 'Anthropic',
    api: 'anthropic-messages',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultApiKeyEnv: 'ANTHROPIC_API_KEY',
    description: 'Claude Opus / Sonnet / Haiku 原生 Messages 协议，强架构规划与代码审查',
    defaultModels: [
      { id: 'claude-opus-4-1', name: 'Claude Opus 4.1', tier: 'architect', vision: true, contextWindow: 200000, efforts: ['medium', 'high', 'max'] },
      { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', tier: 'reasoning', vision: true, contextWindow: 200000, efforts: ['medium', 'high'] },
      { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', tier: 'fast', vision: true, contextWindow: 200000 },
    ],
  },
  {
    id: 'openai',
    name: 'OpenAI / Codex API',
    vendor: 'OpenAI',
    api: 'openai-responses',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultApiKeyEnv: 'OPENAI_API_KEY',
    description: 'OpenAI Responses 接口，支持 GPT-5 / o3 / mini 档位路由',
    defaultModels: [
      { id: 'gpt-5', name: 'GPT-5', tier: 'architect', vision: true, contextWindow: 200000, efforts: ['medium', 'high', 'max'] },
      { id: 'o3', name: 'o3', tier: 'reasoning', contextWindow: 200000, efforts: ['medium', 'high'] },
      { id: 'gpt-5-mini', name: 'GPT-5 Mini', tier: 'fast', vision: true, contextWindow: 200000 },
    ],
  },
  {
    id: 'volcengine-ark',
    name: '火山方舟 Coding Plan (Doubao / DeepSeek)',
    vendor: 'Volcengine',
    api: 'openai-completions',
    defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
    defaultApiKeyEnv: 'VOLCENGINE_ARK_API_KEY',
    description: '火山方舟编程套餐，适合国内高速大并发编码与单测分片',
    defaultModels: [
      { id: 'doubao-seed-code', name: 'Doubao Seed Code', tier: 'balanced', contextWindow: 256000 },
      { id: 'deepseek-r1', name: 'DeepSeek R1 (Ark)', tier: 'reasoning', contextWindow: 131072 },
    ],
  },
  {
    id: 'moonshot-kimi',
    name: 'Moonshot Kimi Coding Plan',
    vendor: 'Moonshot',
    api: 'openai-completions',
    defaultBaseUrl: 'https://api.moonshot.cn/v1',
    defaultApiKeyEnv: 'MOONSHOT_API_KEY',
    description: 'Kimi K2 / Coding Plan，长上下文代码库理解与深度推理',
    defaultModels: [
      { id: 'kimi-k2-0905-preview', name: 'Kimi K2', tier: 'reasoning', contextWindow: 262144, efforts: ['medium', 'high'] },
      { id: 'kimi-k2-turbo-preview', name: 'Kimi K2 Turbo', tier: 'fast', contextWindow: 262144 },
    ],
  },
  {
    id: 'alibaba-dashscope',
    name: '阿里云百炼 Qwen Coding Plan',
    vendor: 'Alibaba',
    api: 'openai-completions',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultApiKeyEnv: 'DASHSCOPE_API_KEY',
    description: 'Qwen-Max / Qwen-Coder 兼容接口，中文文档与多语言工程能力强',
    defaultModels: [
      { id: 'qwen3-max', name: 'Qwen3 Max', tier: 'architect', vision: true, contextWindow: 262144 },
      { id: 'qwen3-coder-plus', name: 'Qwen3 Coder Plus', tier: 'balanced', contextWindow: 262144 },
      { id: 'qwen3-coder-flash', name: 'Qwen3 Coder Flash', tier: 'fast', contextWindow: 131072 },
    ],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter Multi-Model Gateway',
    vendor: 'OpenRouter',
    api: 'openai-completions',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultApiKeyEnv: 'OPENROUTER_API_KEY',
    description: '单一 Key 路由全球多家旗舰与高速模型',
    defaultModels: [
      { id: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet 4.5 (OR)', tier: 'architect', vision: true, contextWindow: 200000 },
      { id: 'google/gemini-2.5-pro', name: 'Gemini 2.5 Pro (OR)', tier: 'reasoning', vision: true, contextWindow: 1000000 },
      { id: 'google/gemini-2.5-flash', name: 'Gemini 2.5 Flash (OR)', tier: 'fast', vision: true, contextWindow: 1000000 },
    ],
  },
  {
    id: 'custom-openai',
    name: '自定义 OpenAI 兼容网关 / 自托管 vLLM',
    vendor: 'Custom',
    api: 'openai-completions',
    defaultBaseUrl: 'http://127.0.0.1:8000/v1',
    defaultApiKeyEnv: 'CUSTOM_LLM_API_KEY',
    description: '接入企业内部网关、LiteLLM、OneAPI、vLLM 或 Ollama',
    defaultModels: [{ id: 'custom-model', name: 'Custom Model', tier: 'balanced', contextWindow: 131072 }],
  },
]

/**
 * Stores user-entered provider API keys strictly in a 0600 local secrets file (never inside git repos or cordis YAML).
 */
export class SwarmSecretStore {
  private readonly filePath: string

  constructor(filePath = path.join(os.homedir(), '.dsh', 'swarm-secrets.json')) {
    this.filePath = filePath
  }

  readAll(): Record<string, string> {
    if (!existsSync(this.filePath)) return {}
    try {
      return JSON.parse(readFileSync(this.filePath, 'utf8')) as Record<string, string>
    } catch {
      return {}
    }
  }

  get(providerId: string, envName?: string): string | null {
    if (envName && process.env[envName]?.trim()) {
      return process.env[envName]!.trim()
    }
    const all = this.readAll()
    return all[providerId]?.trim() || null
  }

  set(providerId: string, apiKey: string): void {
    const all = this.readAll()
    all[providerId] = apiKey.trim()
    mkdirSync(path.dirname(this.filePath), { recursive: true })
    writeFileSync(this.filePath, JSON.stringify(all, null, 2), { encoding: 'utf8', mode: 0o600 })
    try {
      chmodSync(this.filePath, 0o600)
    } catch {
      // Windows NTFS ignores POSIX chmod; file remains under user profile
    }
  }

  delete(providerId: string): void {
    const all = this.readAll()
    delete all[providerId]
    if (existsSync(this.filePath)) {
      writeFileSync(this.filePath, JSON.stringify(all, null, 2), { encoding: 'utf8', mode: 0o600 })
    }
  }
}

/**
 * Generates a DSH-compatible `@deepseek-ai/dsh-llm-pi-ai` YAML patch snippet for the configured providers.
 * Keys are referenced strictly by environment variable name (never embedded in YAML).
 */
export function renderDshPiAiPatchYaml(providers: readonly ConfiguredProvider[]): string {
  const enabled = providers.filter((p) => p.enabled)
  if (enabled.length === 0) {
    return '# No enabled custom providers yet.\n'
  }
  const lines: string[] = [
    '# Generated by dsh-plugin-swarm — attach via `dsh --patch <file>` or copy into your profile cordis.patch.yml',
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
  ]
  for (const p of enabled) {
    const safeKey = p.id.toLowerCase().replace(/[^a-z0-9-]/g, '-')
    lines.push(`      ${safeKey}:`)
    lines.push(`        displayName: ${JSON.stringify(p.displayName)}`)
    lines.push(`        api: ${p.api}`)
    lines.push(`        baseURL: ${JSON.stringify(p.baseUrl)}`)
    if (p.apiKeyEnv) lines.push(`        apiKeyEnv: ${p.apiKeyEnv}`)
    lines.push('        models:')
    for (const m of p.models) {
      lines.push(`          - id: ${JSON.stringify(m.id)}`)
      lines.push(`            name: ${JSON.stringify(m.name)}`)
      lines.push('            contextWindow: 200000')
    }
  }
  return lines.join('\n') + '\n'
}

/**
 * Live HTTP connectivity & model-list test for an OpenAI-compatible or Anthropic provider.
 */
export async function testProviderConnectivity(
  provider: Pick<ConfiguredProvider, 'api' | 'baseUrl'>,
  apiKey: string | null,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: boolean; latencyMs: number; discoveredModels: string[]; error?: string }> {
  const t0 = Date.now()
  const base = provider.baseUrl.replace(/\/+$/, '')
  const url =
    provider.api === 'anthropic-messages'
      ? `${base.replace(/\/v1$/, '')}/v1/models?limit=50`
      : `${base}/models`
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (apiKey) {
    if (provider.api === 'anthropic-messages') {
      headers['x-api-key'] = apiKey
      headers['anthropic-version'] = '2023-06-01'
    } else {
      headers.Authorization = `Bearer ${apiKey}`
    }
  }

  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 8_000)
  try {
    const resp = await fetchFn(url, { method: 'GET', headers, signal: ac.signal })
    clearTimeout(timer)
    const latencyMs = Math.max(1, Date.now() - t0)
    if (!resp.ok) {
      return { ok: false, latencyMs, discoveredModels: [], error: `HTTP ${resp.status} ${resp.statusText}` }
    }
    const body = (await resp.json()) as { data?: Array<{ id?: string }> }
    const discoveredModels = Array.isArray(body?.data)
      ? body.data.map((m) => String(m?.id ?? '')).filter(Boolean).slice(0, 60)
      : []
    return { ok: true, latencyMs, discoveredModels }
  } catch (err) {
    clearTimeout(timer)
    return {
      ok: false,
      latencyMs: Math.max(1, Date.now() - t0),
      discoveredModels: [],
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

/**
 * Probes Zhipu / Z.AI Coding Plan 5h + weekly quota endpoint when applicable.
 */
export async function probeZhipuCodingQuota(
  baseUrl: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<SwarmQuotaInfo> {
  try {
    const u = new URL(baseUrl)
    if (!/(bigmodel\.cn|z\.ai)$/i.test(u.hostname)) {
      return { state: 'provider', label: 'API Provider' }
    }
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 5_000)
    const resp = await fetchFn(`${u.origin}/api/monitor/usage/quota/limit`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: ac.signal,
    })
    clearTimeout(timer)
    if (!resp.ok) return { state: 'provider', label: 'Coding Plan' }
    const json = (await resp.json()) as {
      data?: { limits?: Array<{ type?: string; unit?: number; number?: number; percentage?: number; nextResetTime?: string }> }
    }
    const limits = json.data?.limits ?? []
    const fiveH =
      limits.find((l) => l.unit === 3 && l.number === 5) ??
      limits.find((l) => /5|hour/i.test(l.type ?? '')) ??
      limits.find((l) => /token/i.test(l.type ?? '') && l.unit !== 6)
    const weekly =
      limits.find((l) => l.unit === 6) ??
      limits.find((l) => /week/i.test(l.type ?? ''))
    const used = typeof fiveH?.percentage === 'number' ? Math.round(fiveH.percentage) : null
    const weekUsed = typeof weekly?.percentage === 'number' ? Math.round(weekly.percentage) : null
    const state =
      (used !== null && used >= 98) || (weekUsed !== null && weekUsed >= 98)
        ? 'exhausted'
        : (used !== null && used >= 85) || (weekUsed !== null && weekUsed >= 85)
          ? 'tight'
          : 'ok'
    return enrichQuota({
      state,
      usedPercent: used,
      weeklyUsedPercent: weekUsed,
      label: used !== null ? `5h ${used}%${weekUsed !== null ? ` · 周 ${weekUsed}%` : ''}` : 'Coding Plan',
      resetAt: fiveH?.nextResetTime ?? null,
      weeklyResetAt: weekly?.nextResetTime ?? null,
    })
  } catch {
    return { state: 'provider', label: 'Coding Plan' }
  }
}
