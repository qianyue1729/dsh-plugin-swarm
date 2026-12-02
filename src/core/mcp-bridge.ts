/**
 * Lightweight stdio JSON-RPC 2.0 MCP Server bridge for external Coding Pilots
 * (Antigravity ACP, Claude Code, Codex, OpenCode, Gemini CLI).
 *
 * Launched as a tiny stdio MCP child by the external pilot with environment variables:
 *   - DSH_SWARM_API_URL   (e.g. http://127.0.0.1:3080/api/dsh-swarm)
 *   - DSH_SWARM_ID        (active swarm id)
 *   - DSH_SWARM_MEMBER    (caller member roster name)
 *   - DSH_SWARM_TOKEN     (internal loopback auth token)
 *
 * Exposes `swarm_control`, `board_post`, `board_read`, and `swarm_park` over standard MCP
 * so any external Coding Pilot participates natively in the shared Swarm board!
 */
import readline from 'node:readline'

const API_URL = (process.env.DSH_SWARM_API_URL || '').replace(/\/+$/, '')
const SWARM_ID = process.env.DSH_SWARM_ID || ''
const MEMBER_NAME = process.env.DSH_SWARM_MEMBER || 'worker'
const AUTH_TOKEN = process.env.DSH_SWARM_TOKEN || ''

const TOOLS = [
  {
    name: 'swarm_control',
    description:
      'Control the DSH Swarm cluster: action in [models, route, add, create_squad, plan, memory_read, memory_write, retro, respawn, model, kill, status, telemetry].',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string' },
        name: { type: 'string' },
        brief: { type: 'string' },
        role: { type: 'string' },
        squadId: { type: 'string' },
        title: { type: 'string' },
        goal: { type: 'string' },
        workspace: { type: 'string', enum: ['inherit', 'share'] },
        capability: { type: 'string', enum: ['develop', 'readOnly'] },
        autoRoute: { type: 'boolean' },
        target: { type: 'string' },
        tasks: { type: 'array', items: { type: 'string' } },
        scope: { type: 'string', enum: ['global', 'squad'] },
        content: { type: 'string' },
        handoff: { type: 'string' },
        escalate: { type: 'boolean' },
        plan: { type: 'object' },
      },
    },
  },
  {
    name: 'board_post',
    description: 'Post a message to the Swarm shared board with explicit @mentions (and optional channel).',
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string' },
        channel: { type: 'string' },
      },
    },
  },
  {
    name: 'board_read',
    description: 'Read recent Swarm board messages from permitted channels after a #seq cursor.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string' },
        afterSeq: { type: 'number' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'swarm_park',
    description: 'Enter 0-Token hibernation after delivering your update; auto-wakes on next @mention.',
    inputSchema: {
      type: 'object',
      properties: {
        mentionsOnly: { type: 'boolean' },
      },
    },
  },
]

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

function writeMessage(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

export async function forwardToolCall(
  toolName: string,
  args: Record<string, unknown>,
  config = { apiUrl: API_URL, swarmId: SWARM_ID, memberName: MEMBER_NAME, token: AUTH_TOKEN },
  fetchFn: typeof fetch = fetch,
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  if (!config.apiUrl || !config.swarmId) {
    return {
      isError: true,
      content: [{ type: 'text', text: 'MCP bridge missing DSH_SWARM_API_URL or DSH_SWARM_ID' }],
    }
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (config.token) headers['x-dsh-swarm-token'] = config.token

  const resp = await fetchFn(`${config.apiUrl}/swarms/${encodeURIComponent(config.swarmId)}/mcp-tool`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      memberName: config.memberName,
      tool: toolName,
      args,
    }),
  })
  const text = await resp.text()
  if (!resp.ok) {
    return { isError: true, content: [{ type: 'text', text: `Swarm API error (${resp.status}): ${text}` }] }
  }
  return { content: [{ type: 'text', text }] }
}

export async function handleMcpRequest(
  req: JsonRpcRequest,
  fetchFn: typeof fetch = fetch,
): Promise<Record<string, unknown> | null> {
  if (req.method === 'notifications/initialized' || req.id === undefined) return null

  if (req.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'dsh-plugin-swarm-mcp', version: '0.2.0' },
      },
    }
  }

  if (req.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id: req.id,
      result: { tools: TOOLS },
    }
  }

  if (req.method === 'tools/call') {
    const name = String(req.params?.name ?? '')
    const args = (req.params?.arguments ?? {}) as Record<string, unknown>
    try {
      const result = await forwardToolCall(name, args, undefined, fetchFn)
      return { jsonrpc: '2.0', id: req.id, result }
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id: req.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        },
      }
    }
  }

  return {
    jsonrpc: '2.0',
    id: req.id,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  }
}

// Run stdio loop only when executed directly as a CLI script
const isDirectEntry =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  /mcp-bridge\.(?:js|ts|mjs)$/i.test(process.argv[1])

if (isDirectEntry) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    try {
      const req = JSON.parse(trimmed) as JsonRpcRequest
      const res = await handleMcpRequest(req)
      if (res) writeMessage(res)
    } catch (err) {
      writeMessage({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: err instanceof Error ? err.message : 'Parse error' },
      })
    }
  })
}
