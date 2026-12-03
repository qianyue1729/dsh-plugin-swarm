/**
 * Authenticated HTTP + SSE API handler mounted on DSH's `ctx.webServer` at `/api/dsh-swarm`.
 *
 * Security:
 *  - Honors DSH's `ctx.connection.requestRejection(req)` (Host/Origin/session cookie check) for browser traffic
 *  - Also accepts loopback internal MCP bridge calls carrying `x-dsh-swarm-token`
 *  - Serves a self-contained `/api/dsh-swarm/preview` HTML page loading `lib/standalone.js` for direct browser inspection
 */
import { existsSync, readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import type { SwarmService } from '../core/service.ts'
import { renderDshPiAiPatchYaml } from '../core/providers.ts'
import type { SwarmSseEvent } from '../shared/types.ts'

export interface ConnectionAuthChecker {
  requestRejection?: (req: IncomingMessage) => number | { status: number; message?: string } | undefined
}

async function readJsonBody(req: IncomingMessage, maxBytes = 1_048_576): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) throw new Error('Request body too large')
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  return JSON.parse(text) as Record<string, unknown>
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

export function createSwarmHttpHandler(options: {
  service: SwarmService
  connection?: ConnectionAuthChecker
  getConnection?: () => ConnectionAuthChecker | undefined
  standaloneBundlePath?: string
  onHostDiscovered?: (origin: string) => void
}): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const { service, connection, getConnection, standaloneBundlePath, onHostDiscovered } = options

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (onHostDiscovered && req.headers.host) {
      onHostDiscovered(`http://${req.headers.host}`)
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = url.pathname.replace(/^\/api\/dsh-swarm/, '') || '/'
    const method = (req.method || 'GET').toUpperCase()

    // Allow internal MCP bridge loopback token OR DSH browser session auth
    const tokenHeader = String(req.headers['x-dsh-swarm-token'] ?? '')
    const isInternalToken = Boolean(tokenHeader && tokenHeader === service.internalAuthToken)

    const conn = getConnection ? getConnection() : connection
    if (!isInternalToken && conn?.requestRejection) {
      const rej = conn.requestRejection(req)
      if (rej !== undefined) {
        const status = typeof rej === 'number' ? rej : rej.status
        const message = typeof rej === 'number' ? (rej === 401 ? 'Unauthorized' : 'Forbidden') : rej.message || 'Forbidden'
        sendJson(res, status, { error: message })
        return
      }
    }

    try {
      // 1. Standalone dashboard preview HTML + JS asset (useful for direct debugging or pop-out window)
      if (method === 'GET' && pathname === '/preview') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>DSH Swarm Dashboard</title>
  <style>html,body,#root{margin:0;padding:0;width:100%;height:100%;background:#0b0d12;color:#e8eaed;font-family:"Segoe UI","Microsoft YaHei",sans-serif;}</style>
</head>
<body>
  <div id="root"></div>
  <script src="/api/dsh-swarm/preview.js"></script>
</body>
</html>`)
        return
      }
      if (method === 'GET' && pathname === '/preview.js') {
        if (!standaloneBundlePath || !existsSync(standaloneBundlePath)) {
          sendJson(res, 404, { error: 'Standalone bundle not built. Run npm run build.' })
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(readFileSync(standaloneBundlePath, 'utf8'))
        return
      }

      // 2. Real-time SSE event stream
      if (method === 'GET' && pathname === '/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        })
        const writeEvent = (ev: SwarmSseEvent) => {
          res.write(`data: ${JSON.stringify(ev)}\n\n`)
        }
        writeEvent({ type: 'ready', timestamp: Date.now() })
        const unsub = service.subscribe(writeEvent)
        const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000)
        heartbeat.unref?.()
        req.on('close', () => {
          clearInterval(heartbeat)
          unsub()
        })
        return
      }

      // 3. Catalog (Pilots, Configured Providers, Presets, Models, Router Status)
      if (method === 'GET' && pathname === '/catalog') {
        const force = url.searchParams.get('refresh') === '1'
        const catalog = await service.getCatalog(force)
        sendJson(res, 200, catalog)
        return
      }

      if (method === 'GET' && pathname === '/router/policy') {
        sendJson(res, 200, service.getRoutingPolicy())
        return
      }

      if (method === 'POST' && pathname === '/router/policy') {
        const body = await readJsonBody(req)
        const patch: {
          allowedBackends?: never[] | null
          coordinatorTarget?: string | null
          squadLeadTarget?: string | null
        } = {}
        if ('allowedBackends' in body) {
          patch.allowedBackends = Array.isArray(body.allowedBackends)
            ? (body.allowedBackends.map(String).filter(Boolean) as never[])
            : null
        }
        if ('coordinatorTarget' in body) {
          patch.coordinatorTarget =
            typeof body.coordinatorTarget === 'string' && body.coordinatorTarget.trim()
              ? body.coordinatorTarget.trim()
              : null
        }
        if ('squadLeadTarget' in body) {
          patch.squadLeadTarget =
            typeof body.squadLeadTarget === 'string' && body.squadLeadTarget.trim()
              ? body.squadLeadTarget.trim()
              : null
        }
        const policy = service.setRoutingPolicy(patch)
        sendJson(res, 200, policy)
        return
      }

      if (method === 'GET' && pathname === '/acp-custom') {
        sendJson(res, 200, { customAcp: service.getCustomAcpConfig() })
        return
      }

      if (method === 'POST' && pathname === '/acp-custom') {
        const body = await readJsonBody(req)
        const saved = service.saveCustomAcpConfig(
          body.command
            ? {
                enabled: body.enabled !== false,
                displayName: String(body.displayName ?? 'Custom ACP Agent'),
                command: String(body.command ?? ''),
                args: Array.isArray(body.args) ? body.args.map(String) : [],
                models: Array.isArray(body.models) ? body.models.map(String) : ['default'],
                readOnlySupported: body.readOnlySupported !== false,
              }
            : null,
        )
        sendJson(res, 200, { customAcp: saved })
        return
      }

      if (method === 'GET' && pathname === '/providers/patch') {
        const yaml = renderDshPiAiPatchYaml(service.store.listProviders())
        res.writeHead(200, { 'Content-Type': 'text/yaml; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(yaml)
        return
      }

      if (method === 'POST' && pathname === '/providers') {
        const body = await readJsonBody(req)
        const result = await service.saveProvider({
          id: String(body.id ?? ''),
          presetId: String(body.presetId ?? 'custom-openai'),
          displayName: String(body.displayName ?? body.id ?? ''),
          api: (body.api as 'openai-completions' | 'openai-responses' | 'anthropic-messages') ?? 'openai-completions',
          baseUrl: String(body.baseUrl ?? ''),
          apiKeyEnv: typeof body.apiKeyEnv === 'string' ? body.apiKeyEnv : undefined,
          apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
          models: Array.isArray(body.models) ? (body.models as never[]) : [],
          enabled: body.enabled !== false,
          codingPlan: body.codingPlan !== false,
        })
        sendJson(res, 200, result)
        return
      }

      const testMatch = pathname.match(/^\/providers\/([^/]+)\/test$/)
      if (method === 'POST' && testMatch) {
        const id = decodeURIComponent(testMatch[1]!)
        const result = await service.testProvider(id)
        sendJson(res, 200, result)
        return
      }

      const delProvMatch = pathname.match(/^\/providers\/([^/]+)$/)
      if (method === 'DELETE' && delProvMatch) {
        service.deleteProvider(decodeURIComponent(delProvMatch[1]!))
        sendJson(res, 200, { ok: true })
        return
      }

      // 4. Swarms CRUD & Control
      if (method === 'GET' && pathname === '/swarms') {
        sendJson(res, 200, { swarms: service.listSwarms() })
        return
      }

      if (method === 'POST' && pathname === '/swarms/start') {
        const body = await readJsonBody(req)
        const workspacePath = String(body.workspacePath || process.cwd())
        const task = String(body.task || '').trim()
        if (!task) {
          sendJson(res, 400, { error: 'task 不能为空' })
          return
        }
        const coordinatorTarget =
          typeof body.coordinatorTarget === 'string' && body.coordinatorTarget.trim()
            ? body.coordinatorTarget.trim()
            : null
        const dispatchCoordinator =
          typeof body.dispatchCoordinator === 'boolean'
            ? body.dispatchCoordinator
            : Boolean(coordinatorTarget)
        const resStart = await service.startSwarm({
          task,
          workspacePath,
          title: typeof body.title === 'string' ? body.title : undefined,
          rootSessionId: typeof body.rootSessionId === 'string' ? body.rootSessionId : null,
          coordinatorTarget,
          dispatchCoordinator,
        })
        sendJson(res, 200, resStart)
        return
      }

      const swarmGet = pathname.match(/^\/swarms\/([^/]+)$/)
      if (method === 'GET' && swarmGet) {
        const snap = service.getSnapshot(decodeURIComponent(swarmGet[1]!))
        if (!snap) {
          sendJson(res, 404, { error: 'Swarm not found' })
          return
        }
        sendJson(res, 200, snap)
        return
      }

      const postMatch = pathname.match(/^\/swarms\/([^/]+)\/post$/)
      if (method === 'POST' && postMatch) {
        const body = await readJsonBody(req)
        const post = service.postToBoard({
          swarmId: decodeURIComponent(postMatch[1]!),
          author: String(body.author || 'human'),
          text: String(body.text || ''),
          channel: typeof body.channel === 'string' ? body.channel : undefined,
        })
        sendJson(res, 200, { post })
        return
      }

      const toolMatch = pathname.match(/^\/swarms\/([^/]+)\/mcp-tool$/)
      if (method === 'POST' && toolMatch) {
        const body = await readJsonBody(req)
        const out = await service.executeSwarmTool(
          decodeURIComponent(toolMatch[1]!),
          String(body.memberName || 'worker'),
          String(body.tool || ''),
          (body.args as Record<string, unknown>) ?? {},
        )
        sendJson(res, 200, out)
        return
      }

      const stopMatch = pathname.match(/^\/swarms\/([^/]+)\/stop$/)
      if (method === 'POST' && stopMatch) {
        await service.stopSwarm(decodeURIComponent(stopMatch[1]!))
        sendJson(res, 200, { ok: true })
        return
      }

      const memDocMatch = pathname.match(/^\/swarms\/([^/]+)\/memory$/)
      if (memDocMatch) {
        const swarmId = decodeURIComponent(memDocMatch[1]!)
        if (method === 'GET') {
          const scope = url.searchParams.get('scope') === 'squad' ? 'squad' : 'global'
          const squadId = url.searchParams.get('squadId') || undefined
          const content = service.readMemory({ swarmId, scope, squadId })
          sendJson(res, 200, { scope, squadId: squadId ?? null, content })
          return
        }
        if (method === 'POST') {
          const body = await readJsonBody(req)
          const scope = body.scope === 'squad' ? 'squad' : 'global'
          const squadId = typeof body.squadId === 'string' ? body.squadId : undefined
          const filePath = service.writeMemory({
            swarmId,
            callerName: 'human',
            scope,
            squadId,
            content: String(body.content ?? ''),
          })
          sendJson(res, 200, { ok: true, path: filePath })
          return
        }
      }

      const memMatch = pathname.match(/^\/swarms\/([^/]+)\/members\/([^/]+)\/(kill|model|respawn|transcript|approval|message)$/)
      if (memMatch) {
        const swarmId = decodeURIComponent(memMatch[1]!)
        const name = decodeURIComponent(memMatch[2]!)
        const op = memMatch[3]!
        if (op === 'transcript' && method === 'GET') {
          const afterId = Number(url.searchParams.get('afterId') || '0') || 0
          const limit = Number(url.searchParams.get('limit') || '150') || 150
          sendJson(res, 200, { events: service.listTranscript(swarmId, name, afterId, limit) })
          return
        }
        if (method === 'POST') {
          const body = await readJsonBody(req)
          if (op === 'message') {
            const text = String(body.text || '').trim()
            if (!text) {
              sendJson(res, 400, { error: 'text 不能为空' })
              return
            }
            sendJson(res, 200, { post: service.sendDirectInstruction(swarmId, name, text) })
            return
          }
          if (op === 'kill') {
            sendJson(res, 200, { member: await service.killMember(swarmId, name) })
            return
          }
          if (op === 'approval') {
            const decision = body.decision === 'allow' ? 'allow' : 'deny'
            sendJson(res, 200, { member: service.resolveMemberApproval(swarmId, name, decision) })
            return
          }
          if (op === 'model') {
            sendJson(res, 200, {
              member: await service.switchMemberModel({
                swarmId,
                name,
                target: typeof body.target === 'string' ? body.target : undefined,
                effort: typeof body.effort === 'string' ? body.effort : undefined,
                reason: typeof body.reason === 'string' ? body.reason : undefined,
                escalate: Boolean(body.escalate),
              }),
            })
            return
          }
          if (op === 'respawn') {
            sendJson(res, 200, {
              member: await service.respawnMember({
                swarmId,
                name,
                handoff: String(body.handoff || '继续当前未完成任务'),
                escalate: Boolean(body.escalate),
              }),
            })
            return
          }
        }
      }

      const routeMatch = pathname.match(/^\/swarms\/([^/]+)\/route$/)
      if (method === 'POST' && routeMatch) {
        const swarmId = decodeURIComponent(routeMatch[1]!)
        const body = await readJsonBody(req)
        const decision = await service.routeSubtask({
          swarmId,
          task: String(body.task || 'General coding subtask'),
          role: typeof body.role === 'string' ? (body.role as never) : undefined,
          requiresVision: Boolean(body.requiresVision),
          escalated: Boolean(body.escalate),
        })
        sendJson(res, 200, { decision })
        return
      }

      const retroMatch = pathname.match(/^\/swarms\/([^/]+)\/retro$/)
      if (method === 'POST' && retroMatch) {
        const swarmId = decodeURIComponent(retroMatch[1]!)
        const body = await readJsonBody(req)
        const post = service.triggerRetro({
          swarmId,
          callerName: 'human',
          squadId: typeof body.squadId === 'string' ? body.squadId : undefined,
          reason: typeof body.reason === 'string' ? body.reason : undefined,
        })
        sendJson(res, 200, { post })
        return
      }

      // Workspace-jailed image viewer for Screenshot Gallery & Lightbox
      const fileMatch = pathname.match(/^\/swarms\/([^/]+)\/file$/)
      if (method === 'GET' && fileMatch) {
        const swarmId = decodeURIComponent(fileMatch[1]!)
        const snap = service.getSnapshot(swarmId)
        if (!snap) {
          sendJson(res, 404, { error: 'Swarm not found' })
          return
        }
        const relOrAbs = url.searchParams.get('path') || ''
        if (!relOrAbs) {
          sendJson(res, 400, { error: 'Missing path' })
          return
        }
        const candidate = path.isAbsolute(relOrAbs) ? path.resolve(relOrAbs) : path.resolve(snap.workspacePath, relOrAbs)
        const allowedRoots = [
          path.resolve(snap.workspacePath),
          ...snap.members.map((m) => path.resolve(m.workspace.dir)),
          ...snap.squads.filter((s) => s.workspaceDir).map((s) => path.resolve(s.workspaceDir!)),
        ]
        const normCand = process.platform === 'win32' ? candidate.toLowerCase() : candidate
        const isInside = allowedRoots.some((root) => {
          const normRoot = process.platform === 'win32' ? root.toLowerCase() : root
          return normCand === normRoot || normCand.startsWith(normRoot + path.sep)
        })
        if (!isInside || !existsSync(candidate)) {
          sendJson(res, 403, { error: 'Screenshot file outside swarm workspace or not found' })
          return
        }
        const ext = path.extname(candidate).toLowerCase()
        const mimeMap: Record<string, string> = {
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.webp': 'image/webp',
          '.gif': 'image/gif',
          '.svg': 'image/svg+xml',
        }
        const contentType = mimeMap[ext]
        if (!contentType) {
          sendJson(res, 415, { error: 'Only image files are served via screenshot endpoint' })
          return
        }
        res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'private, max-age=30' })
        res.end(readFileSync(candidate))
        return
      }

      sendJson(res, 404, { error: `Unknown swarm endpoint: ${method} ${pathname}` })
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
    }
  }
}

export function resolveStandaloneBundlePath(libDir: string): string {
  return path.join(libDir, 'standalone.js')
}
