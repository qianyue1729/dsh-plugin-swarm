/**
 * Typed HTTP + SSE client talking to `dsh-plugin-swarm`'s `/api/dsh-swarm` endpoints (`v0.3.0`).
 */
import type {
  ConfiguredProvider,
  CustomAcpConfig,
  SwarmCatalogSnapshot,
  SwarmMember,
  SwarmMemberRole,
  SwarmPost,
  SwarmRoutingDecision,
  SwarmSnapshot,
  SwarmSseEvent,
  SwarmSummary,
  SwarmTranscriptEvent,
} from '../shared/types.ts'

const API_BASE = '/api/dsh-swarm'

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  })
  const text = await res.text()
  let parsed: unknown
  try {
    parsed = text ? JSON.parse(text) : {}
  } catch {
    parsed = { error: text }
  }
  if (!res.ok) {
    const errMsg =
      typeof parsed === 'object' && parsed !== null && 'error' in parsed
        ? String((parsed as { error: unknown }).error)
        : `HTTP ${res.status}`
    throw new Error(errMsg)
  }
  return parsed as T
}

export const swarmApi = {
  async listSwarms(): Promise<SwarmSummary[]> {
    const data = await requestJson<{ swarms: SwarmSummary[] }>('/swarms')
    return data.swarms
  },

  async getSnapshot(swarmId: string): Promise<SwarmSnapshot> {
    return requestJson<SwarmSnapshot>(`/swarms/${encodeURIComponent(swarmId)}`)
  },

  async startSwarm(input: {
    task: string
    workspacePath: string
    title?: string
    rootSessionId?: string | null
    coordinatorTarget?: string | null
    dispatchCoordinator?: boolean
  }): Promise<{ swarm: SwarmSnapshot; coordinatorPrompt: string; coordinatorDispatched?: boolean }> {
    return requestJson('/swarms/start', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  },

  async stopSwarm(swarmId: string): Promise<void> {
    await requestJson(`/swarms/${encodeURIComponent(swarmId)}/stop`, { method: 'POST', body: '{}' })
  },

  async postMessage(swarmId: string, text: string, channel?: string): Promise<SwarmPost> {
    const data = await requestJson<{ post: SwarmPost }>(`/swarms/${encodeURIComponent(swarmId)}/post`, {
      method: 'POST',
      body: JSON.stringify({ author: 'human', text, channel }),
    })
    return data.post
  },

  async switchMemberModel(
    swarmId: string,
    name: string,
    input: { target?: string; effort?: string | null; reason?: string; escalate?: boolean },
  ): Promise<SwarmMember> {
    const data = await requestJson<{ member: SwarmMember }>(
      `/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(name)}/model`,
      { method: 'POST', body: JSON.stringify(input) },
    )
    return data.member
  },

  async respawnMember(swarmId: string, name: string, handoff: string, escalate = true): Promise<SwarmMember> {
    const data = await requestJson<{ member: SwarmMember }>(
      `/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(name)}/respawn`,
      { method: 'POST', body: JSON.stringify({ handoff, escalate }) },
    )
    return data.member
  },

  async killMember(swarmId: string, name: string): Promise<SwarmMember> {
    const data = await requestJson<{ member: SwarmMember }>(
      `/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(name)}/kill`,
      { method: 'POST', body: '{}' },
    )
    return data.member
  },

  async getTranscript(swarmId: string, name: string, afterId = 0): Promise<SwarmTranscriptEvent[]> {
    const data = await requestJson<{ events: SwarmTranscriptEvent[] }>(
      `/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(name)}/transcript?afterId=${afterId}`,
    )
    return data.events
  },

  async resolveApproval(swarmId: string, name: string, decision: 'allow' | 'deny'): Promise<SwarmMember> {
    const data = await requestJson<{ member: SwarmMember }>(
      `/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(name)}/approval`,
      { method: 'POST', body: JSON.stringify({ decision }) },
    )
    return data.member
  },

  async sendMemberMessage(swarmId: string, name: string, text: string): Promise<SwarmPost> {
    const data = await requestJson<{ post: SwarmPost }>(
      `/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(name)}/message`,
      { method: 'POST', body: JSON.stringify({ text }) },
    )
    return data.post
  },

  async routeAdvice(
    swarmId: string,
    input: { task: string; role?: SwarmMemberRole; requiresVision?: boolean; escalate?: boolean },
  ): Promise<SwarmRoutingDecision> {
    const data = await requestJson<{ decision: SwarmRoutingDecision }>(
      `/swarms/${encodeURIComponent(swarmId)}/route`,
      { method: 'POST', body: JSON.stringify(input) },
    )
    return data.decision
  },

  async triggerRetro(swarmId: string, squadId?: string, reason?: string): Promise<SwarmPost> {
    const data = await requestJson<{ post: SwarmPost }>(`/swarms/${encodeURIComponent(swarmId)}/retro`, {
      method: 'POST',
      body: JSON.stringify({ squadId, reason }),
    })
    return data.post
  },

  screenshotFileUrl(swarmId: string, filePath: string): string {
    return `${API_BASE}/swarms/${encodeURIComponent(swarmId)}/file?path=${encodeURIComponent(filePath)}`
  },

  async readMemory(swarmId: string, scope: 'global' | 'squad', squadId?: string): Promise<string> {
    const qs = new URLSearchParams({ scope })
    if (squadId) qs.set('squadId', squadId)
    const data = await requestJson<{ content: string }>(`/swarms/${encodeURIComponent(swarmId)}/memory?${qs.toString()}`)
    return data.content
  },

  async writeMemory(swarmId: string, scope: 'global' | 'squad', content: string, squadId?: string): Promise<string> {
    const data = await requestJson<{ path: string }>(`/swarms/${encodeURIComponent(swarmId)}/memory`, {
      method: 'POST',
      body: JSON.stringify({ scope, squadId, content }),
    })
    return data.path
  },

  async getCatalog(refresh = false): Promise<SwarmCatalogSnapshot> {
    return requestJson<SwarmCatalogSnapshot>(`/catalog${refresh ? '?refresh=1' : ''}`)
  },

  async setRoutingPolicy(
    input:
      | string[]
      | null
      | {
          allowedBackends?: string[] | null
          coordinatorTarget?: string | null
          squadLeadTarget?: string | null
        },
  ): Promise<{ allowedBackends: string[] | null; coordinatorTarget?: string | null; squadLeadTarget?: string | null }> {
    const body = input === null || Array.isArray(input) ? { allowedBackends: input } : input
    return requestJson('/router/policy', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  },

  async saveCustomAcp(cfg: CustomAcpConfig | null): Promise<{ customAcp: CustomAcpConfig | null }> {
    return requestJson('/acp-custom', {
      method: 'POST',
      body: JSON.stringify(cfg ?? {}),
    })
  },

  async saveProvider(input: {
    id: string
    presetId: string
    displayName: string
    api: 'openai-completions' | 'openai-responses' | 'anthropic-messages'
    baseUrl: string
    apiKeyEnv?: string
    apiKey?: string
    models: ConfiguredProvider['models']
    enabled?: boolean
    codingPlan?: boolean
  }): Promise<{ provider: ConfiguredProvider }> {
    return requestJson('/providers', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  },

  async testProvider(id: string): Promise<{ ok: boolean; latencyMs: number; discoveredModels: string[]; error?: string }> {
    return requestJson(`/providers/${encodeURIComponent(id)}/test`, { method: 'POST', body: '{}' })
  },

  async deleteProvider(id: string): Promise<void> {
    await requestJson(`/providers/${encodeURIComponent(id)}`, { method: 'DELETE' })
  },

  async getDshPatchYaml(): Promise<string> {
    const res = await fetch(`${API_BASE}/providers/patch`)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.text()
  },

  subscribeEvents(onEvent: (ev: SwarmSseEvent) => void): () => void {
    if (typeof EventSource === 'undefined') return () => {}
    const es = new EventSource(`${API_BASE}/events`)
    es.onmessage = (msg) => {
      try {
        const ev = JSON.parse(msg.data) as SwarmSseEvent
        onEvent(ev)
      } catch {
        // Ignore malformed pings
      }
    }
    return () => {
      es.close()
    }
  },
}
