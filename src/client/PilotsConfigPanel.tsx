/**
 * Phase 2: Pilots Detection, 5h/Weekly Quota Health Bars, Multi-Vendor Coding Plan Presets,
 * Connectivity Test, and DSH `llm-pi-ai` Patch Export Panel.
 */
import { useState } from 'react'
import type { ReactNode } from 'react'
import type { CodingPlanPreset, ConfiguredProvider, SwarmBackendKind, SwarmCatalogSnapshot, SwarmQuotaInfo } from '../shared/types.ts'
import { swarmApi } from './api.ts'

const BACKEND_LABELS: ReadonlyArray<{ id: SwarmBackendKind; label: string }> = [
  { id: 'dsh-in-process', label: 'DSH 进程内 API / Coding Plan' },
  { id: 'claude-code', label: 'Claude Code CLI' },
  { id: 'codex', label: 'OpenAI Codex CLI' },
  { id: 'gemini-cli', label: 'Gemini CLI (ACP)' },
  { id: 'opencode', label: 'OpenCode (ACP)' },
  { id: 'zcode', label: 'ZCode CLI' },
  { id: 'antigravity', label: 'Antigravity (ACP)' },
  { id: 'custom-acp', label: 'Custom ACP' },
]

const CLI_ACP_BACKENDS: SwarmBackendKind[] = [
  'claude-code',
  'codex',
  'gemini-cli',
  'opencode',
  'zcode',
  'antigravity',
  'custom-acp',
]

export interface PilotsConfigPanelProps {
  catalog: SwarmCatalogSnapshot | null
  onRefreshCatalog: (force?: boolean) => Promise<void>
}

function quotaToneColor(percent: number | null | undefined, state: SwarmQuotaInfo['state']): string {
  if (state === 'exhausted' || (percent != null && percent >= 90)) return '#f43f5e'
  if (state === 'tight' || (percent != null && percent >= 70)) return '#f59e0b'
  return '#22c55e'
}

function QuotaBars({ quota }: { quota: SwarmQuotaInfo }): ReactNode {
  const hasPrimary = typeof quota.usedPercent === 'number'
  const hasWeekly = typeof quota.weeklyUsedPercent === 'number'
  const forecast = quota.forecast
  const paceLabel =
    forecast?.pace === 'critical'
      ? '临近耗尽'
      : forecast?.pace === 'elevated'
        ? '消耗偏快'
        : forecast?.pace === 'safe'
          ? '节奏健康'
          : null
  const paceTone = forecast?.pace === 'critical' ? 'rose' : forecast?.pace === 'elevated' ? 'amber' : 'emerald'

  if (!hasPrimary && !hasWeekly) {
    return (
      <div style={{ fontSize: 11, color: '#94a0b8', display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span>额度状态：{quota.label || quota.state}</span>
        {forecast?.resetInText && (
          <span className="dsh-swarm-pill" data-tone="cyan">
            {forecast.resetInText}
          </span>
        )}
      </div>
    )
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
      {hasPrimary && (
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, marginBottom: 2 }}>
            <span style={{ color: '#94a0b8' }}>5h 窗口额度</span>
            <span className="dsh-swarm-mono">{Math.round(quota.usedPercent!)}% 已用</span>
          </div>
          <div className="dsh-swarm-bar-track">
            <div
              className="dsh-swarm-bar-fill"
              style={{
                width: `${Math.min(100, Math.max(0, quota.usedPercent!))}%`,
                background: quotaToneColor(quota.usedPercent, quota.state),
              }}
            />
          </div>
        </div>
      )}
      {hasWeekly && (
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, marginBottom: 2 }}>
            <span style={{ color: '#94a0b8' }}>周额度窗口</span>
            <span className="dsh-swarm-mono">{Math.round(quota.weeklyUsedPercent!)}% 已用</span>
          </div>
          <div className="dsh-swarm-bar-track">
            <div
              className="dsh-swarm-bar-fill"
              style={{
                width: `${Math.min(100, Math.max(0, quota.weeklyUsedPercent!))}%`,
                background: quotaToneColor(quota.weeklyUsedPercent, quota.state),
              }}
            />
          </div>
        </div>
      )}
      {(paceLabel || forecast?.resetInText) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 2 }}>
          {paceLabel && (
            <span className="dsh-swarm-pill" data-tone={paceTone}>
              {paceLabel}
            </span>
          )}
          {forecast?.resetInText && (
            <span className="dsh-swarm-mono" style={{ fontSize: 10.5, color: '#94a0b8' }}>
              ⏱ {forecast.resetInText}
            </span>
          )}
        </div>
      )}
    </div>
  )
}

export function PilotsConfigPanel({ catalog, onRefreshCatalog }: PilotsConfigPanelProps): ReactNode {
  const [selectedPresetId, setSelectedPresetId] = useState<string>('zhipu-coding-plan')
  const [providerId, setProviderId] = useState('zhipu-coding')
  const [displayName, setDisplayName] = useState('智谱 GLM Coding Plan')
  const [api, setApi] = useState<'openai-completions' | 'openai-responses' | 'anthropic-messages'>('openai-completions')
  const [baseUrl, setBaseUrl] = useState('https://open.bigmodel.cn/api/coding/paas/v4')
  const [apiKeyEnv, setApiKeyEnv] = useState('ZHIPU_CODING_API_KEY')
  const [apiKey, setApiKey] = useState('')
  const [modelsText, setModelsText] = useState('glm-4.7, glm-4.5-air')
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; latencyMs: number; message: string }>>({})
  const [patchYaml, setPatchYaml] = useState<string | null>(null)
  const [copiedPatch, setCopiedPatch] = useState(false)
  const [policySaving, setPolicySaving] = useState(false)
  const [policyFeedback, setPolicyFeedback] = useState<string | null>(null)
  const [acpName, setAcpName] = useState(catalog?.customAcp?.displayName || 'My Custom ACP Agent')
  const [acpCmd, setAcpCmd] = useState(catalog?.customAcp?.command || '')
  const [acpArgs, setAcpArgs] = useState(catalog?.customAcp?.args?.join(' ') || '--acp')
  const [acpModels, setAcpModels] = useState(catalog?.customAcp?.models?.join(', ') || 'default')
  const [acpSaving, setAcpSaving] = useState(false)
  const [acpFeedback, setAcpFeedback] = useState<string | null>(null)

  const allowedBackends = catalog?.routingPolicy?.allowedBackends ?? null
  const coordinatorTarget = catalog?.routingPolicy?.coordinatorTarget ?? null
  const squadLeadTarget = catalog?.routingPolicy?.squadLeadTarget ?? null
  const isCliAcpOnly =
    Array.isArray(allowedBackends) &&
    allowedBackends.length > 0 &&
    allowedBackends.every((b) => b !== 'dsh-in-process')
  const isApiOnly =
    Array.isArray(allowedBackends) &&
    allowedBackends.length === 1 &&
    allowedBackends[0] === 'dsh-in-process'
  const flagshipModels = (catalog?.models ?? []).filter(
    (m) => m.profile.tier === 'architect' || m.profile.tier === 'reasoning',
  )
  const leadModelOptions = flagshipModels.length > 0 ? flagshipModels : (catalog?.models ?? [])

  const handleSaveCustomAcp = async (disable = false) => {
    setAcpSaving(true)
    setAcpFeedback(null)
    try {
      if (disable) {
        await swarmApi.saveCustomAcp(null)
        setAcpCmd('')
        setAcpFeedback('已停用自定义 ACP 智能体。')
      } else {
        if (!acpCmd.trim()) {
          setAcpFeedback('请填写 ACP 可执行命令或绝对路径')
          return
        }
        await swarmApi.saveCustomAcp({
          enabled: true,
          displayName: acpName.trim() || 'Custom ACP Agent',
          command: acpCmd.trim(),
          args: acpArgs
            .split(/\s+/)
            .map((s) => s.trim())
            .filter(Boolean),
          models: acpModels
            .split(/[,\n]/)
            .map((s) => s.trim())
            .filter(Boolean),
          readOnlySupported: true,
        })
        setAcpFeedback(`已保存自定义 ACP 智能体「${acpName.trim() || acpCmd.trim()}」，已写入 ~/.dsh/swarm/custom-acp.json。`)
      }
      await onRefreshCatalog(true)
    } catch (err) {
      setAcpFeedback(`保存失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setAcpSaving(false)
    }
  }

  const updatePolicyPatch = async (
    patch: {
      allowedBackends?: SwarmBackendKind[] | null
      coordinatorTarget?: string | null
      squadLeadTarget?: string | null
    },
    label: string,
  ) => {
    setPolicySaving(true)
    setPolicyFeedback(null)
    try {
      await swarmApi.setRoutingPolicy(patch)
      setPolicyFeedback(`路由策略已更新：${label}`)
      await onRefreshCatalog(true)
    } catch (err) {
      setPolicyFeedback(`切换失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setPolicySaving(false)
    }
  }

  const updateRoutingPolicy = async (next: SwarmBackendKind[] | null, label: string) => {
    await updatePolicyPatch({ allowedBackends: next }, label)
  }

  const toggleSingleBackend = async (backend: SwarmBackendKind) => {
    const current = new Set<SwarmBackendKind>(
      allowedBackends ?? BACKEND_LABELS.map((b) => b.id),
    )
    if (current.has(backend)) {
      if (current.size <= 1) {
        setPolicyFeedback('至少保留 1 个允许调度的后端引擎')
        return
      }
      current.delete(backend)
    } else {
      current.add(backend)
    }
    const nextList = [...current]
    const allSelected = nextList.length === BACKEND_LABELS.length
    await updateRoutingPolicy(allSelected ? null : nextList, allSelected ? '全部就绪引擎' : nextList.join(' + '))
  }

  const applyPreset = (preset: CodingPlanPreset) => {
    setSelectedPresetId(preset.id)
    setProviderId(preset.id)
    setDisplayName(preset.name)
    setApi(preset.api)
    setBaseUrl(preset.defaultBaseUrl)
    setApiKeyEnv(preset.defaultApiKeyEnv)
    setApiKey('')
    setModelsText(preset.defaultModels.map((m) => m.id).join(', '))
    setFeedback(null)
  }

  const handleSaveProvider = async () => {
    if (!providerId.trim() || !baseUrl.trim()) {
      setFeedback('请填写 Provider ID 与 Base URL')
      return
    }
    setSaving(true)
    setFeedback(null)
    try {
      const preset = catalog?.presets.find((p) => p.id === selectedPresetId)
      const ids = modelsText
        .split(/[,\n]/)
        .map((s) => s.trim())
        .filter(Boolean)
      const models: ConfiguredProvider['models'] = ids.map((id) => {
        const hit = preset?.defaultModels.find((m) => m.id === id)
        return {
          id,
          name: hit?.name ?? id,
          tier: hit?.tier ?? 'balanced',
          vision: hit?.vision,
          efforts: hit?.efforts,
        }
      })
      await swarmApi.saveProvider({
        id: providerId.trim(),
        presetId: selectedPresetId,
        displayName: displayName.trim() || providerId.trim(),
        api,
        baseUrl: baseUrl.trim(),
        apiKeyEnv: apiKeyEnv.trim() || undefined,
        apiKey: apiKey.trim() || undefined,
        models,
        codingPlan: true,
        enabled: true,
      })
      setApiKey('')
      setFeedback(`已保存「${displayName || providerId}」，密钥已安全加密写入本机 0600 凭据库。`)
      await onRefreshCatalog(true)
    } catch (err) {
      setFeedback(`保存失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSaving(false)
    }
  }

  const handleTestProvider = async (id: string) => {
    setTestResults((prev) => ({ ...prev, [id]: { ok: true, latencyMs: 0, message: '探测中...' } }))
    try {
      const res = await swarmApi.testProvider(id)
      setTestResults((prev) => ({
        ...prev,
        [id]: {
          ok: res.ok,
          latencyMs: res.latencyMs,
          message: res.ok
            ? `连通成功 (${res.latencyMs}ms${res.discoveredModels.length > 0 ? ` · 发现 ${res.discoveredModels.length} 个模型` : ''})`
            : `失败：${res.error || '无法连通'}`,
        },
      }))
      if (res.ok) await onRefreshCatalog(true)
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [id]: { ok: false, latencyMs: 0, message: err instanceof Error ? err.message : String(err) },
      }))
    }
  }

  const handleDeleteProvider = async (id: string) => {
    await swarmApi.deleteProvider(id)
    await onRefreshCatalog(true)
  }

  const handleLoadPatch = async () => {
    const yaml = await swarmApi.getDshPatchYaml()
    setPatchYaml(yaml)
    setCopiedPatch(false)
  }

  const handleCopyPatch = async () => {
    if (!patchYaml || typeof navigator === 'undefined') return
    await navigator.clipboard?.writeText(patchYaml)
    setCopiedPatch(true)
    setTimeout(() => setCopiedPatch(false), 2000)
  }

  if (!catalog) {
    return (
      <div className="dsh-swarm-empty">
        <div>正在探测本机 Coding Pilots 与模型服务...</div>
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* Section 0: Hierarchical Routing Policy (L0 Coordinator + L1/L2+ MT Flagship Cohort + Sector Scope) */}
      <div className="dsh-swarm-card">
        <div className="dsh-swarm-card-title">
          <span>0. 蜂群分层路由策略（L0 总控 & 各级 MT 限定各家旗舰 · 扇区内自由调度）</span>
          <span className="dsh-swarm-pill" data-tone={coordinatorTarget || squadLeadTarget || allowedBackends ? 'cyan' : 'emerald'}>
            {coordinatorTarget || squadLeadTarget
              ? `总控/MT 已手选旗舰 · 扇区：${allowedBackends ? allowedBackends.join('+') : '自由调度'}`
              : allowedBackends
                ? `总控/MT：各家旗舰自动 · 扇区：${allowedBackends.join(' + ')}`
                : '默认：总控/MT 各家旗舰 · 扇区内自由调度'}
          </span>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
          <button
            type="button"
            disabled={policySaving}
            className={`dsh-swarm-btn dsh-swarm-btn-sm ${allowedBackends === null && !coordinatorTarget && !squadLeadTarget ? 'dsh-swarm-btn-primary' : ''}`}
            onClick={() =>
              void updatePolicyPatch(
                { allowedBackends: null, coordinatorTarget: null, squadLeadTarget: null },
                '总控 & 各级 MT 自动锁定各家旗舰 · 扇区内自由调度',
              )
            }
          >
            ★ 总控/MT 自动选各家旗舰 · 扇区自由 (默认)
          </button>
          <button
            type="button"
            disabled={policySaving}
            className={`dsh-swarm-btn dsh-swarm-btn-sm ${isCliAcpOnly ? 'dsh-swarm-btn-primary' : ''}`}
            onClick={() => void updateRoutingPolicy(CLI_ACP_BACKENDS, '扇区仅限 CLI / ACP 智能体')}
          >
            扇区仅 CLI / ACP 智能体
          </button>
          <button
            type="button"
            disabled={policySaving}
            className={`dsh-swarm-btn dsh-swarm-btn-sm ${isApiOnly ? 'dsh-swarm-btn-primary' : ''}`}
            onClick={() => void updateRoutingPolicy(['dsh-in-process'], '扇区仅限多厂商 API / Coding Plan')}
          >
            扇区仅 API / Coding Plan
          </button>
        </div>

        {/* Optional Flagship Pinning for L0 Coordinator & L1/L2+ Squad Leads */}
        <div className="dsh-swarm-grid-2" style={{ gap: 10, marginBottom: 10 }}>
          <div>
            <label style={{ fontSize: 11.5, color: '#94a0b8', display: 'block', marginBottom: 4 }}>
              L0 总控 (Coordinator) 旗舰模型
            </label>
            <select
              className="dsh-swarm-input"
              disabled={policySaving}
              value={coordinatorTarget || ''}
              onChange={(e) => {
                const val = e.target.value || null
                const label = val ? catalog.models.find((m) => m.target === val)?.modelLabel || val : '自动选各家旗舰'
                void updatePolicyPatch({ coordinatorTarget: val }, `L0 总控 → ${label}`)
              }}
            >
              <option value="">默认（自动限定在各家旗舰池内选型）</option>
              {leadModelOptions.map((m) => (
                <option key={`coord-${m.target}`} value={m.target}>
                  ★ [{m.backend}] {m.modelLabel} ({m.profile.tier})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label style={{ fontSize: 11.5, color: '#94a0b8', display: 'block', marginBottom: 4 }}>
              L1 / L2+ 各级 MT 主管 (Squad Lead) 旗舰模型
            </label>
            <select
              className="dsh-swarm-input"
              disabled={policySaving}
              value={squadLeadTarget || ''}
              onChange={(e) => {
                const val = e.target.value || null
                const label = val ? catalog.models.find((m) => m.target === val)?.modelLabel || val : '自动选各家旗舰'
                void updatePolicyPatch({ squadLeadTarget: val }, `各级 MT 主管 → ${label}`)
              }}
            >
              <option value="">默认（自动限定在各家旗舰池内帕累托选型）</option>
              {leadModelOptions.map((m) => (
                <option key={`lead-${m.target}`} value={m.target}>
                  ★ [{m.backend}] {m.modelLabel} ({m.profile.tier})
                </option>
              ))}
            </select>
          </div>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          <span style={{ fontSize: 11.5, color: '#94a0b8', marginRight: 4 }}>扇区内部成员允许引擎：</span>
          <button
            type="button"
            disabled={policySaving}
            className={`dsh-swarm-btn dsh-swarm-btn-sm ${allowedBackends === null ? 'dsh-swarm-btn-primary' : ''}`}
            onClick={() => void updateRoutingPolicy(null, '扇区内部自由调度')}
          >
            {allowedBackends === null ? '✓ ' : '○ '}全部自由使用
          </button>
          {BACKEND_LABELS.map((b) => {
            const active = allowedBackends === null || allowedBackends.includes(b.id)
            return (
              <button
                key={b.id}
                type="button"
                disabled={policySaving}
                className={`dsh-swarm-btn dsh-swarm-btn-sm ${active ? 'dsh-swarm-btn-primary' : ''}`}
                style={active ? undefined : { opacity: 0.45 }}
                onClick={() => void toggleSingleBackend(b.id)}
              >
                {active ? '✓ ' : '○ '}
                {b.label}
              </button>
            )
          })}
        </div>
        <div style={{ fontSize: 11.5, color: policyFeedback?.startsWith('切换失败') ? '#fda4af' : '#94a0b8', marginTop: 8 }}>
          {policyFeedback ||
            '默认策略：L0 总控与 L1/L2+ 各级 MT 主管自动限制在各家旗舰模型池内路由（也可在上方按需锁定某款旗舰），各扇区内部成员则按下方允许引擎自由调度。'}
        </div>
      </div>

      {/* Section 1: External & In-Process Pilots Health */}
      <div className="dsh-swarm-card">
        <div className="dsh-swarm-card-title">
          <span>1. 本机 Coding Pilots & 额度健康面板</span>
          <button type="button" className="dsh-swarm-btn dsh-swarm-btn-sm" onClick={() => void onRefreshCatalog(true)}>
            ↻ 重新探测
          </button>
        </div>
        <div className="dsh-swarm-pilot-grid">
          {catalog.pilots.map((pilot) => (
            <div key={pilot.backend} className="dsh-swarm-pilot-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                <strong style={{ fontSize: 13 }}>{pilot.displayName}</strong>
                <span
                  className="dsh-swarm-pill"
                  data-tone={pilot.installed && pilot.loggedIn ? 'emerald' : pilot.installed ? 'amber' : 'rose'}
                >
                  <span className="dsh-swarm-dot" />
                  {pilot.installed && pilot.loggedIn ? '就绪' : pilot.installed ? '待登录' : '未安装'}
                </span>
              </div>
              <div style={{ fontSize: 11.5, color: '#94a0b8', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <span>协议：{pilot.category.toUpperCase()}</span>
                <span>模型数：{pilot.modelsCount}</span>
                {pilot.supportsResume && <span>支持冷热续接</span>}
              </div>
              <QuotaBars quota={pilot.quota} />
              {pilot.binaryPath && (
                <div className="dsh-swarm-mono" style={{ fontSize: 10.5, color: '#64748b', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {pilot.binaryPath}
                </div>
              )}
              {(!pilot.installed || !pilot.loggedIn) && (
                <div
                  className="dsh-swarm-mono"
                  style={{
                    fontSize: 10.5,
                    color: '#cbd5e1',
                    background: 'rgba(255,255,255,0.04)',
                    padding: '5px 7px',
                    borderRadius: 6,
                  }}
                >
                  {!pilot.installed ? pilot.installHint : pilot.loginHint}
                </div>
              )}
            </div>
          ))}
        </div>

        {/* Custom ACP Agent Registration */}
        <div
          style={{
            marginTop: 14,
            paddingTop: 12,
            borderTop: '1px solid rgba(255,255,255,0.08)',
          }}
        >
          <div style={{ fontSize: 12, fontWeight: 600, color: '#cbd5e1', marginBottom: 8 }}>
            接入任意自定义 ACP 智能体 / Coding Plan 代理（支持标准 JSON-RPC stdio ACP）
          </div>
          <div className="dsh-swarm-grid-2" style={{ gap: 8 }}>
            <div>
              <label style={{ fontSize: 11, color: '#94a0b8', display: 'block', marginBottom: 3 }}>显示名称</label>
              <input className="dsh-swarm-input" value={acpName} onChange={(e) => setAcpName(e.target.value)} />
            </div>
            <div>
              <label style={{ fontSize: 11, color: '#94a0b8', display: 'block', marginBottom: 3 }}>可执行命令或绝对路径</label>
              <input
                className="dsh-swarm-input"
                placeholder="例如: my-agent 或 /usr/local/bin/my-acp-server"
                value={acpCmd}
                onChange={(e) => setAcpCmd(e.target.value)}
              />
            </div>
            <div>
              <label style={{ fontSize: 11, color: '#94a0b8', display: 'block', marginBottom: 3 }}>启动参数（空格分隔）</label>
              <input className="dsh-swarm-input" placeholder="--acp" value={acpArgs} onChange={(e) => setAcpArgs(e.target.value)} />
            </div>
            <div>
              <label style={{ fontSize: 11, color: '#94a0b8', display: 'block', marginBottom: 3 }}>暴露模型列表（逗号分隔）</label>
              <input
                className="dsh-swarm-input"
                placeholder="default, fast-coder"
                value={acpModels}
                onChange={(e) => setAcpModels(e.target.value)}
              />
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 8, gap: 8, flexWrap: 'wrap' }}>
            <div style={{ fontSize: 11.5, color: acpFeedback?.startsWith('保存失败') ? '#fda4af' : '#94a0b8' }}>
              {acpFeedback || '配置存于 ~/.dsh/swarm/custom-acp.json，亦可通过环境变量 DSH_SWARM_CUSTOM_ACP_CMD 声明。'}
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              {catalog.customAcp?.enabled && (
                <button
                  type="button"
                  disabled={acpSaving}
                  className="dsh-swarm-btn dsh-swarm-btn-sm dsh-swarm-btn-danger"
                  onClick={() => void handleSaveCustomAcp(true)}
                >
                  停用
                </button>
              )}
              <button
                type="button"
                disabled={acpSaving}
                className="dsh-swarm-btn dsh-swarm-btn-sm dsh-swarm-btn-primary"
                onClick={() => void handleSaveCustomAcp(false)}
              >
                {acpSaving ? '保存中...' : '保存自定义 ACP'}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Section 2: Multi-Vendor Coding Plan / API Quick Setup */}
      <div className="dsh-swarm-card">
        <div className="dsh-swarm-card-title">
          <span>2. 多厂商 Coding Plan / API 快捷接入（零全局污染）</span>
          <span className="dsh-swarm-pill" data-tone="cyan">
            已聚合 {catalog.models.length} 个可调度模型
          </span>
        </div>

        {/* Preset Picker Chips */}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
          {catalog.presets.map((p) => (
            <button
              key={p.id}
              type="button"
              className={`dsh-swarm-btn dsh-swarm-btn-sm ${selectedPresetId === p.id ? 'dsh-swarm-btn-primary' : ''}`}
              onClick={() => applyPreset(p)}
              title={p.description}
            >
              {p.name}
            </button>
          ))}
        </div>

        {/* Add / Update Provider Form */}
        <div className="dsh-swarm-grid-2" style={{ gap: 10 }}>
          <div>
            <label style={{ fontSize: 11.5, color: '#94a0b8', display: 'block', marginBottom: 4 }}>Provider ID</label>
            <input className="dsh-swarm-input" value={providerId} onChange={(e) => setProviderId(e.target.value)} />
          </div>
          <div>
            <label style={{ fontSize: 11.5, color: '#94a0b8', display: 'block', marginBottom: 4 }}>显示名称</label>
            <input className="dsh-swarm-input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
          </div>
          <div>
            <label style={{ fontSize: 11.5, color: '#94a0b8', display: 'block', marginBottom: 4 }}>API 协议</label>
            <select
              className="dsh-swarm-input"
              value={api}
              onChange={(e) => setApi(e.target.value as 'openai-completions' | 'openai-responses' | 'anthropic-messages')}
            >
              <option value="openai-completions">OpenAI Compatible (/chat/completions)</option>
              <option value="openai-responses">OpenAI Responses API</option>
              <option value="anthropic-messages">Anthropic Messages API</option>
            </select>
          </div>
          <div>
            <label style={{ fontSize: 11.5, color: '#94a0b8', display: 'block', marginBottom: 4 }}>Base URL</label>
            <input className="dsh-swarm-input" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
          </div>
          <div>
            <label style={{ fontSize: 11.5, color: '#94a0b8', display: 'block', marginBottom: 4 }}>环境变量名 (可选)</label>
            <input className="dsh-swarm-input" value={apiKeyEnv} onChange={(e) => setApiKeyEnv(e.target.value)} />
          </div>
          <div>
            <label style={{ fontSize: 11.5, color: '#94a0b8', display: 'block', marginBottom: 4 }}>API Key（留空则读取环境变量）</label>
            <input
              type="password"
              className="dsh-swarm-input"
              placeholder="sk-..."
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </div>
        </div>

        <div style={{ marginTop: 10 }}>
          <label style={{ fontSize: 11.5, color: '#94a0b8', display: 'block', marginBottom: 4 }}>模型列表（逗号分隔）</label>
          <input className="dsh-swarm-input" value={modelsText} onChange={(e) => setModelsText(e.target.value)} />
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 10, gap: 8, flexWrap: 'wrap' }}>
          <div style={{ fontSize: 12, color: feedback?.startsWith('保存失败') ? '#fda4af' : '#86efac' }}>
            {feedback || '密钥仅存于 ~/.dsh/swarm-secrets.json (0600)，绝不写入项目 Git 仓库或全局 ~/.claude 配置。'}
          </div>
          <button
            type="button"
            className="dsh-swarm-btn dsh-swarm-btn-primary"
            disabled={saving}
            onClick={() => void handleSaveProvider()}
          >
            {saving ? '保存中...' : '+ 保存接入配置'}
          </button>
        </div>

        {/* Configured Providers List */}
        {catalog.providers.length > 0 && (
          <div style={{ marginTop: 14, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: '#cbd5e1' }}>已配置的 Coding Plan / API 服务：</div>
            {catalog.providers.map((p) => {
              const tr = testResults[p.id]
              return (
                <div key={p.id} className="dsh-swarm-squad-card">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <strong>{p.displayName}</strong>
                      <span className="dsh-swarm-mono" style={{ color: '#94a0b8' }}>({p.id})</span>
                      <span className="dsh-swarm-pill" data-tone={p.hasApiKey ? 'emerald' : 'amber'}>
                        {p.hasApiKey ? 'Key 已配置' : `等待 ${p.apiKeyEnv}`}
                      </span>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button type="button" className="dsh-swarm-btn dsh-swarm-btn-sm" onClick={() => void handleTestProvider(p.id)}>
                        测试连通
                      </button>
                      <button type="button" className="dsh-swarm-btn dsh-swarm-btn-sm dsh-swarm-btn-danger" onClick={() => void handleDeleteProvider(p.id)}>
                        移除
                      </button>
                    </div>
                  </div>
                  <div className="dsh-swarm-mono" style={{ fontSize: 11, color: '#64748b' }}>
                    {p.baseUrl} · 模型：{p.models.map((m) => m.id).join(', ')}
                  </div>
                  <QuotaBars quota={p.quota} />
                  {tr && (
                    <div style={{ fontSize: 11.5, color: tr.ok ? '#86efac' : '#fda4af' }}>
                      {tr.message}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Section 3: DSH llm-pi-ai YAML Patch Generator */}
      <div className="dsh-swarm-card">
        <div className="dsh-swarm-card-title">
          <span>3. 同步给 DSH 主会话（llm-pi-ai YAML 补丁）</span>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" className="dsh-swarm-btn dsh-swarm-btn-sm" onClick={() => void handleLoadPatch()}>
              生成 YAML 补丁
            </button>
            {patchYaml && (
              <button type="button" className="dsh-swarm-btn dsh-swarm-btn-sm dsh-swarm-btn-primary" onClick={() => void handleCopyPatch()}>
                {copiedPatch ? '✓ 已复制' : '复制 YAML'}
              </button>
            )}
          </div>
        </div>
        {patchYaml ? (
          <pre
            className="dsh-swarm-mono"
            style={{
              background: '#080a0f',
              border: '1px solid rgba(255,255,255,0.08)',
              borderRadius: 8,
              padding: 10,
              overflowX: 'auto',
              margin: 0,
              color: '#cbd5e1',
            }}
          >
            {patchYaml}
          </pre>
        ) : (
          <div style={{ fontSize: 12, color: '#94a0b8' }}>
            点击「生成 YAML 补丁」即可一键导出标准 <code>@deepseek-ai/dsh-llm-pi-ai</code> 配置文件，供 DSH 主聊天窗口复用同一套 Coding Plan 通道。
          </div>
        )}
      </div>
    </div>
  )
}
