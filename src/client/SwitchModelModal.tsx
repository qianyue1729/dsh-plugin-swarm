/**
 * Interactive Model Switch Modal (`v0.3.0`) matching original `SwitchModelModal`:
 *  - Searchable multi-vendor model catalog with tier, Coding Plan, and quota badges
 *  - One-click「✨ AI 智能路由推荐」calling `/api/dsh-swarm/swarms/:id/route`
 *  - Effort picker + switch reason audit note
 */
import { useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { SwarmMember, SwarmModelOption, SwarmRoutingDecision } from '../shared/types.ts'
import { swarmApi } from './api.ts'

export interface SwitchModelModalProps {
  swarmId: string
  member: SwarmMember
  models: SwarmModelOption[]
  onClose: () => void
  onSwitched: () => Promise<void>
}

export function SwitchModelModal({ swarmId, member, models, onClose, onSwitched }: SwitchModelModalProps): ReactNode {
  const currentTarget = `${member.backend}::${member.providerId}::${member.modelId}`
  const [filter, setFilter] = useState('')
  const [selectedTarget, setSelectedTarget] = useState(currentTarget)
  const [effort, setEffort] = useState(member.effort ?? '')
  const [reason, setReason] = useState('')
  const [routing, setRouting] = useState(false)
  const [advice, setAdvice] = useState<SwarmRoutingDecision | null>(null)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const filteredModels = useMemo(() => {
    const q = filter.trim().toLowerCase()
    if (!q) return models
    return models.filter(
      (m) =>
        m.modelLabel.toLowerCase().includes(q) ||
        m.modelId.toLowerCase().includes(q) ||
        m.providerLabel.toLowerCase().includes(q) ||
        m.backend.toLowerCase().includes(q) ||
        m.profile.tier.toLowerCase().includes(q),
    )
  }, [models, filter])

  const selectedOption = models.find((m) => m.target === selectedTarget) ?? null

  const handleRouteAdvice = async () => {
    setRouting(true)
    setErr(null)
    try {
      const dec = await swarmApi.routeAdvice(swarmId, {
        task: reason.trim() || `为 ${member.name} (${member.role}) 推荐高性价比模型`,
        role: member.role,
        escalate: member.consecutiveRejects > 0 || member.state === 'error',
      })
      setAdvice(dec)
      setSelectedTarget(dec.target)
      if (dec.effort) setEffort(dec.effort)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setRouting(false)
    }
  }

  const handleApply = async () => {
    setSaving(true)
    setErr(null)
    try {
      await swarmApi.switchMemberModel(swarmId, member.name, {
        target: selectedTarget,
        effort: effort || null,
        reason: reason.trim() || advice?.reason || undefined,
      })
      await onSwitched()
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="dsh-swarm-modal-backdrop" onClick={onClose}>
      <div className="dsh-swarm-modal" style={{ maxWidth: 640 }} onClick={(e) => e.stopPropagation()} data-testid="dsh-swarm-switch-modal">
        <div className="dsh-swarm-modal-head">
          <span>为 @{member.name} 切换模型 / 跨厂商引擎</span>
          <button type="button" className="dsh-swarm-btn dsh-swarm-btn-sm" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="dsh-swarm-modal-body">
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <input
              className="dsh-swarm-input"
              style={{ flex: 1, minWidth: 180 }}
              placeholder="搜索厂商、模型名、档位 (architect/reasoning/fast)..."
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            <button
              type="button"
              className="dsh-swarm-btn dsh-swarm-btn-primary dsh-swarm-btn-sm"
              disabled={routing}
              onClick={() => void handleRouteAdvice()}
            >
              {routing ? '路由计算中...' : '✨ AI 智能路由推荐'}
            </button>
          </div>

          {advice && (
            <div
              style={{
                padding: '9px 11px',
                borderRadius: 9,
                background: 'rgba(91,140,255,0.12)',
                border: '1px solid rgba(91,140,255,0.35)',
                fontSize: 12,
                display: 'flex',
                flexDirection: 'column',
                gap: 3,
              }}
            >
              <div style={{ fontWeight: 700, color: '#bfdbfe' }}>
                推荐：{advice.modelLabel} ({advice.backend}) · 档位 {advice.tier} · 置信度 {Math.round(advice.confidence * 100)}%
              </div>
              <div style={{ color: '#cbd5e1', fontSize: 11.5 }}>{advice.reason}</div>
            </div>
          )}

          {err && <div style={{ color: '#fda4af', fontSize: 12 }}>{err}</div>}

          <div style={{ maxHeight: 240, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
            {filteredModels.length === 0 ? (
              <div style={{ fontSize: 12, color: '#94a0b8', padding: 12, textAlign: 'center' }}>
                未匹配到可用模型，请先在「接入与额度」配置厂商或检查搜索词。
              </div>
            ) : (
              filteredModels.map((opt) => {
                const isSelected = opt.target === selectedTarget
                const isCurrent = opt.target === currentTarget
                return (
                  <button
                    key={opt.target}
                    type="button"
                    onClick={() => {
                      setSelectedTarget(opt.target)
                      if (opt.efforts.length > 0 && !opt.efforts.includes(effort)) {
                        setEffort(opt.efforts[Math.floor(opt.efforts.length / 2)] ?? '')
                      }
                    }}
                    style={{
                      textAlign: 'left',
                      padding: '8px 11px',
                      borderRadius: 9,
                      border: isSelected ? '1px solid #5b8cff' : '1px solid rgba(255,255,255,0.08)',
                      background: isSelected ? 'rgba(91,140,255,0.16)' : 'rgba(255,255,255,0.025)',
                      color: '#eef1f7',
                      cursor: 'pointer',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 8,
                    }}
                  >
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 12.5 }}>{opt.modelLabel}</strong>
                        <span className="dsh-swarm-pill" data-tone="cyan">
                          {opt.backend}
                        </span>
                        <span className="dsh-swarm-pill" data-tone="accent">
                          {opt.profile.tier}
                        </span>
                        {isCurrent && (
                          <span className="dsh-swarm-pill" data-tone="emerald">
                            当前
                          </span>
                        )}
                      </div>
                      <span style={{ fontSize: 11, color: '#94a0b8' }}>
                        {opt.providerLabel} · {opt.profile.bestFor}
                      </span>
                    </div>
                    <span
                      className="dsh-swarm-pill"
                      data-tone={opt.quota.state === 'exhausted' ? 'rose' : opt.quota.state === 'tight' ? 'amber' : 'emerald'}
                    >
                      {opt.quota.label || opt.quota.state}
                    </span>
                  </button>
                )
              })
            )}
          </div>

          <div className="dsh-swarm-grid-2" style={{ gap: 8 }}>
            <div>
              <label style={{ fontSize: 11.5, color: '#94a0b8', display: 'block', marginBottom: 4 }}>思考深度 (Effort)</label>
              <select className="dsh-swarm-input" value={effort} onChange={(e) => setEffort(e.target.value)}>
                <option value="">默认</option>
                {(selectedOption?.efforts.length ? selectedOption.efforts : ['low', 'medium', 'high', 'xhigh', 'max']).map((ef) => (
                  <option key={ef} value={ef}>
                    {ef}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label style={{ fontSize: 11.5, color: '#94a0b8', display: 'block', marginBottom: 4 }}>切换原因（写入路由记录）</label>
              <input
                className="dsh-swarm-input"
                placeholder="例如：遇到并发难题升档 / 原通道限流切换"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </div>
          </div>
        </div>

        <div className="dsh-swarm-modal-foot">
          <button type="button" className="dsh-swarm-btn" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="dsh-swarm-btn dsh-swarm-btn-primary"
            disabled={saving || !selectedTarget}
            onClick={() => void handleApply()}
          >
            {saving ? '切换中...' : '确认切换'}
          </button>
        </div>
      </div>
    </div>
  )
}
