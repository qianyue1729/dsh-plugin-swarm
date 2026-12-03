/**
 * Durable SQLite store for `dsh-plugin-swarm` using Node 22+'s built-in `node:sqlite` (`DatabaseSync`).
 *
 * Highlights:
 *  - Zero native C++ build dependencies (runs out-of-the-box on Windows/macOS/Linux with Node >= 22.13)
 *  - WAL journal mode + 15s `busy_timeout` so high-concurrency multi-agent waves never crash with SQLITE_BUSY
 *  - Indexed `(swarm_id, channel, seq)` queries for fast channel-isolated board reads & noise-reduction metrics
 *  - Stores swarms, squads, members, `#seq`-ordered posts, telemetry counters, and user-configured Coding Plan providers
 */
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  ConfiguredProvider,
  SwarmBackendKind,
  SwarmMember,
  SwarmPlan,
  SwarmPost,
  SwarmRouterStatus,
  SwarmRoutingPolicy,
  SwarmSnapshot,
  SwarmSquad,
  SwarmStatus,
  SwarmSummary,
  SwarmTelemetry,
  SwarmTranscriptEvent,
} from '../shared/types.ts'

export interface TelemetryCounters {
  totalWakes: number
  routerCalls: number
  local4bHits: number
  fallbackHits: number
  spilloverEvents: number
  escalations: number
  failovers: number
  routerLatencySumMs: number
  routerLatencyCount: number
}

const DEFAULT_COUNTERS: TelemetryCounters = {
  totalWakes: 0,
  routerCalls: 0,
  local4bHits: 0,
  fallbackHits: 0,
  spilloverEvents: 0,
  escalations: 0,
  failovers: 0,
  routerLatencySumMs: 0,
  routerLatencyCount: 0,
}

export class SwarmStore {
  private readonly db: DatabaseSync

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA synchronous = NORMAL;')
    this.db.exec('PRAGMA busy_timeout = 15000;')
    this.db.exec('PRAGMA foreign_keys = ON;')
    this.migrate()
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS swarms (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        task TEXT NOT NULL,
        status TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        root_session_id TEXT,
        plan_json TEXT,
        global_memory TEXT NOT NULL DEFAULT '',
        counters_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS squads (
        swarm_id TEXT NOT NULL,
        id TEXT NOT NULL,
        data_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (swarm_id, id),
        FOREIGN KEY (swarm_id) REFERENCES swarms(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS members (
        swarm_id TEXT NOT NULL,
        name TEXT NOT NULL,
        data_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (swarm_id, name),
        FOREIGN KEY (swarm_id) REFERENCES swarms(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS posts (
        swarm_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        channel TEXT NOT NULL,
        author TEXT NOT NULL,
        mentions_json TEXT NOT NULL,
        text TEXT NOT NULL,
        screenshot_path TEXT,
        screenshot_caption TEXT,
        tags_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (swarm_id, seq),
        FOREIGN KEY (swarm_id) REFERENCES swarms(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_posts_swarm_channel_seq
        ON posts (swarm_id, channel, seq);

      CREATE TABLE IF NOT EXISTS providers (
        id TEXT PRIMARY KEY,
        data_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS member_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        swarm_id TEXT NOT NULL,
        member_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT,
        text TEXT NOT NULL,
        stream_id TEXT,
        turn_index INTEGER,
        status TEXT,
        duration_ms INTEGER,
        model_label TEXT,
        tool_call_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER,
        FOREIGN KEY (swarm_id) REFERENCES swarms(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_member_events_lookup
        ON member_events (swarm_id, member_name, id);
    `)

    // Backward-compatible additive migration for existing v0.3.0 SQLite databases
    const cols = new Set(
      (this.db.prepare('PRAGMA table_info(member_events)').all() as Array<{ name: string }>).map((c) => c.name),
    )
    const addCol = (name: string, ddl: string) => {
      if (!cols.has(name)) {
        this.db.exec(`ALTER TABLE member_events ADD COLUMN ${name} ${ddl};`)
      }
    }
    addCol('stream_id', 'TEXT')
    addCol('turn_index', 'INTEGER')
    addCol('status', 'TEXT')
    addCol('duration_ms', 'INTEGER')
    addCol('model_label', 'TEXT')
    addCol('tool_call_id', 'TEXT')
    addCol('updated_at', 'INTEGER')
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_member_events_stream
        ON member_events (swarm_id, member_name, stream_id);
    `)
  }

  close(): void {
    this.db.close()
  }

  // ---- Swarms ----

  createSwarm(input: {
    id: string
    title: string
    task: string
    workspacePath: string
    rootSessionId?: string | null
    now?: number
  }): void {
    const now = input.now ?? Date.now()
    this.db
      .prepare(
        `INSERT INTO swarms (id, title, task, status, workspace_path, root_session_id, plan_json, global_memory, counters_json, created_at, updated_at)
         VALUES (?, ?, ?, 'active', ?, ?, NULL, '', ?, ?, ?)`,
      )
      .run(input.id, input.title, input.task, input.workspacePath, input.rootSessionId ?? null, JSON.stringify(DEFAULT_COUNTERS), now, now)
  }

  updateSwarmMeta(
    swarmId: string,
    patch: {
      title?: string
      status?: SwarmStatus
      plan?: SwarmPlan | null
      globalMemory?: string
    },
  ): void {
    const row = this.db.prepare('SELECT title, status, plan_json, global_memory FROM swarms WHERE id = ?').get(swarmId) as
      | { title: string; status: string; plan_json: string | null; global_memory: string }
      | undefined
    if (!row) throw new Error(`Swarm not found: ${swarmId}`)
    const title = patch.title ?? row.title
    const status = patch.status ?? row.status
    const planJson = patch.plan === undefined ? row.plan_json : patch.plan ? JSON.stringify(patch.plan) : null
    const globalMemory = patch.globalMemory ?? row.global_memory
    this.db
      .prepare('UPDATE swarms SET title = ?, status = ?, plan_json = ?, global_memory = ?, updated_at = ? WHERE id = ?')
      .run(title, status, planJson, globalMemory, Date.now(), swarmId)
  }

  bumpCounters(swarmId: string, delta: Partial<TelemetryCounters>): void {
    const row = this.db.prepare('SELECT counters_json FROM swarms WHERE id = ?').get(swarmId) as
      | { counters_json: string }
      | undefined
    if (!row) return
    const cur: TelemetryCounters = { ...DEFAULT_COUNTERS, ...safeJson(row.counters_json, {}) }
    const next: TelemetryCounters = {
      totalWakes: cur.totalWakes + (delta.totalWakes ?? 0),
      routerCalls: cur.routerCalls + (delta.routerCalls ?? 0),
      local4bHits: cur.local4bHits + (delta.local4bHits ?? 0),
      fallbackHits: cur.fallbackHits + (delta.fallbackHits ?? 0),
      spilloverEvents: cur.spilloverEvents + (delta.spilloverEvents ?? 0),
      escalations: cur.escalations + (delta.escalations ?? 0),
      failovers: cur.failovers + (delta.failovers ?? 0),
      routerLatencySumMs: cur.routerLatencySumMs + (delta.routerLatencySumMs ?? 0),
      routerLatencyCount: cur.routerLatencyCount + (delta.routerLatencyCount ?? 0),
    }
    this.db.prepare('UPDATE swarms SET counters_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(next), Date.now(), swarmId)
  }

  findSwarmByRootSession(rootSessionId: string): string | null {
    const row = this.db
      .prepare('SELECT id FROM swarms WHERE root_session_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(rootSessionId) as { id: string } | undefined
    return row?.id ?? null
  }

  listSwarms(): SwarmSummary[] {
    const rows = this.db
      .prepare('SELECT id, title, status, workspace_path, created_at, updated_at FROM swarms ORDER BY updated_at DESC')
      .all() as Array<{
      id: string
      title: string
      status: SwarmStatus
      workspace_path: string
      created_at: number
      updated_at: number
    }>
    return rows.map((r) => {
      const members = this.listMembers(r.id)
      const squads = this.listSquads(r.id)
      const postCountRow = this.db.prepare('SELECT COUNT(*) AS c FROM posts WHERE swarm_id = ?').get(r.id) as { c: number }
      const estimatedCostUsd = round6(members.reduce((acc, m) => acc + (m.estimatedCostUsd || 0), 0))
      return {
        id: r.id,
        title: r.title,
        status: r.status,
        workspacePath: r.workspace_path,
        memberCount: members.length,
        activeCount: members.filter((m) => m.state === 'working' || m.state === 'waiting').length,
        squadCount: squads.length,
        postCount: postCountRow.c,
        estimatedCostUsd,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }
    })
  }

  getSnapshot(swarmId: string, routerStatus: SwarmRouterStatus, activeSubprocesses = 0): SwarmSnapshot | null {
    const row = this.db.prepare('SELECT * FROM swarms WHERE id = ?').get(swarmId) as
      | {
          id: string
          title: string
          task: string
          status: SwarmStatus
          workspace_path: string
          root_session_id: string | null
          plan_json: string | null
          global_memory: string
          counters_json: string
          created_at: number
          updated_at: number
        }
      | undefined
    if (!row) return null

    const squads = this.listSquads(swarmId)
    const members = this.listMembers(swarmId)
    const posts = this.listPosts(swarmId, { limit: 1000 })
    const counters: TelemetryCounters = { ...DEFAULT_COUNTERS, ...safeJson(row.counters_json, {}) }

    const totalInputTokens = members.reduce((a, m) => a + m.inputTokens, 0)
    const totalOutputTokens = members.reduce((a, m) => a + m.outputTokens, 0)
    const totalCacheReadTokens = members.reduce((a, m) => a + m.cacheReadTokens, 0)
    const estimatedCostUsd = round6(members.reduce((a, m) => a + m.estimatedCostUsd, 0))
    // All-flagship reference baseline ($15/1M input, $75/1M output, $1.5/1M cache read)
    const uncached = Math.max(0, totalInputTokens - totalCacheReadTokens)
    const allFlagshipBaselineUsd = round6((uncached * 15 + totalCacheReadTokens * 1.5 + totalOutputTokens * 75) / 1_000_000)
    const savingsPercent =
      allFlagshipBaselineUsd > 0 ? Math.max(0, Math.round(((allFlagshipBaselineUsd - estimatedCostUsd) / allFlagshipBaselineUsd) * 1000) / 10) : 0

    const telemetry: SwarmTelemetry = {
      totalInputTokens,
      totalOutputTokens,
      totalCacheReadTokens,
      cacheHitRate: totalInputTokens > 0 ? Math.round((totalCacheReadTokens / totalInputTokens) * 1000) / 10 : 0,
      estimatedCostUsd,
      allFlagshipBaselineUsd,
      savingsPercent,
      totalTurns: members.reduce((a, m) => a + m.turns, 0),
      totalWakes: counters.totalWakes,
      hibernatedCount: members.filter((m) => m.state === 'hibernated').length,
      activeSubprocesses,
      routerCalls: counters.routerCalls,
      local4bHits: counters.local4bHits,
      fallbackHits: counters.fallbackHits,
      spilloverEvents: counters.spilloverEvents,
      escalations: counters.escalations,
      failovers: counters.failovers,
      avgRouterLatencyMs:
        counters.routerLatencyCount > 0 ? Math.round(counters.routerLatencySumMs / counters.routerLatencyCount) : null,
    }

    return {
      id: row.id,
      title: row.title,
      task: row.task,
      status: row.status,
      workspacePath: row.workspace_path,
      rootSessionId: row.root_session_id,
      plan: row.plan_json ? safeJson<SwarmPlan | null>(row.plan_json, null) : null,
      globalMemory: row.global_memory,
      squads,
      members,
      posts,
      telemetry,
      routerStatus,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  // ---- Squads ----

  upsertSquad(swarmId: string, squad: SwarmSquad): void {
    this.db
      .prepare(
        `INSERT INTO squads (swarm_id, id, data_json, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(swarm_id, id) DO UPDATE SET data_json = excluded.data_json`,
      )
      .run(swarmId, squad.id, JSON.stringify(squad), squad.createdAt)
    this.touchSwarm(swarmId)
  }

  listSquads(swarmId: string): SwarmSquad[] {
    const rows = this.db
      .prepare('SELECT data_json FROM squads WHERE swarm_id = ? ORDER BY created_at ASC')
      .all(swarmId) as Array<{ data_json: string }>
    return rows.map((r) => JSON.parse(r.data_json) as SwarmSquad)
  }

  getSquad(swarmId: string, squadId: string): SwarmSquad | null {
    const row = this.db
      .prepare('SELECT data_json FROM squads WHERE swarm_id = ? AND id = ?')
      .get(swarmId, squadId) as { data_json: string } | undefined
    return row ? (JSON.parse(row.data_json) as SwarmSquad) : null
  }

  // ---- Members ----

  upsertMember(swarmId: string, member: SwarmMember): void {
    this.db
      .prepare(
        `INSERT INTO members (swarm_id, name, data_json, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(swarm_id, name) DO UPDATE SET data_json = excluded.data_json`,
      )
      .run(swarmId, member.name, JSON.stringify(member), member.createdAt)
    this.touchSwarm(swarmId)
  }

  listMembers(swarmId: string): SwarmMember[] {
    const rows = this.db
      .prepare('SELECT data_json FROM members WHERE swarm_id = ? ORDER BY created_at ASC')
      .all(swarmId) as Array<{ data_json: string }>
    return rows.map((r) => JSON.parse(r.data_json) as SwarmMember)
  }

  getMember(swarmId: string, name: string): SwarmMember | null {
    const row = this.db
      .prepare('SELECT data_json FROM members WHERE swarm_id = ? AND name = ?')
      .get(swarmId, name) as { data_json: string } | undefined
    return row ? (JSON.parse(row.data_json) as SwarmMember) : null
  }

  // ---- Posts (#seq strictly monotonic per swarm) ----

  appendPost(input: {
    swarmId: string
    channel: string
    author: string
    mentions: string[]
    text: string
    screenshotPath?: string | null
    screenshotCaption?: string | null
    tags?: string[]
    now?: number
  }): SwarmPost {
    const now = input.now ?? Date.now()
    const maxRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM posts WHERE swarm_id = ?')
      .get(input.swarmId) as { m: number }
    const seq = maxRow.m + 1
    const post: SwarmPost = {
      seq,
      swarmId: input.swarmId,
      channel: input.channel,
      author: input.author,
      mentions: input.mentions,
      text: input.text,
      screenshotPath: input.screenshotPath ?? null,
      screenshotCaption: input.screenshotCaption ?? null,
      tags: input.tags ?? [],
      createdAt: now,
    }
    this.db
      .prepare(
        `INSERT INTO posts (swarm_id, seq, channel, author, mentions_json, text, screenshot_path, screenshot_caption, tags_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        post.swarmId,
        post.seq,
        post.channel,
        post.author,
        JSON.stringify(post.mentions),
        post.text,
        post.screenshotPath,
        post.screenshotCaption,
        JSON.stringify(post.tags),
        post.createdAt,
      )
    this.touchSwarm(input.swarmId)
    return post
  }

  listPosts(
    swarmId: string,
    options: {
      channel?: string
      channels?: readonly string[]
      afterSeq?: number
      limit?: number
    } = {},
  ): SwarmPost[] {
    const afterSeq = options.afterSeq ?? 0
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 2000)

    let rows: Array<{
      swarm_id: string
      seq: number
      channel: string
      author: string
      mentions_json: string
      text: string
      screenshot_path: string | null
      screenshot_caption: string | null
      tags_json: string
      created_at: number
    }>

    const newestFirst = options.afterSeq === undefined
    const orderSql = newestFirst ? 'ORDER BY seq DESC' : 'ORDER BY seq ASC'

    if (options.channel) {
      rows = this.db
        .prepare(
          `SELECT * FROM posts WHERE swarm_id = ? AND channel = ? AND seq > ? ${orderSql} LIMIT ?`,
        )
        .all(swarmId, options.channel, afterSeq, limit) as typeof rows
    } else if (options.channels && options.channels.length > 0) {
      const placeholders = options.channels.map(() => '?').join(', ')
      rows = this.db
        .prepare(
          `SELECT * FROM posts WHERE swarm_id = ? AND channel IN (${placeholders}) AND seq > ? ${orderSql} LIMIT ?`,
        )
        .all(swarmId, ...options.channels, afterSeq, limit) as typeof rows
    } else {
      rows = this.db
        .prepare(`SELECT * FROM posts WHERE swarm_id = ? AND seq > ? ${orderSql} LIMIT ?`)
        .all(swarmId, afterSeq, limit) as typeof rows
    }

    if (newestFirst) rows.reverse()

    return rows.map((r) => ({
      seq: r.seq,
      swarmId: r.swarm_id,
      channel: r.channel,
      author: r.author,
      mentions: safeJson<string[]>(r.mentions_json, []),
      text: r.text,
      screenshotPath: r.screenshot_path,
      screenshotCaption: r.screenshot_caption,
      tags: safeJson<string[]>(r.tags_json, []),
      createdAt: r.created_at,
    }))
  }

  latestSeq(swarmId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM posts WHERE swarm_id = ?')
      .get(swarmId) as { m: number }
    return row.m
  }

  // ---- Providers (user-configured Coding Plans / APIs) ----

  upsertProvider(provider: ConfiguredProvider): void {
    this.db
      .prepare(
        `INSERT INTO providers (id, data_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at`,
      )
      .run(provider.id, JSON.stringify(provider), Date.now())
  }

  listProviders(): ConfiguredProvider[] {
    const rows = this.db.prepare('SELECT data_json FROM providers ORDER BY id ASC').all() as Array<{
      data_json: string
    }>
    return rows.map((r) => JSON.parse(r.data_json) as ConfiguredProvider)
  }

  deleteProvider(id: string): void {
    this.db.prepare('DELETE FROM providers WHERE id = ?').run(id)
  }

  // ---- Member Live Transcript Events ----

  appendTranscriptEvent(input: {
    swarmId: string
    memberName: string
    kind: SwarmTranscriptEvent['kind']
    title?: string | null
    text: string
    streamId?: string | null
    turnIndex?: number | null
    status?: 'streaming' | 'done' | 'error' | null
    durationMs?: number | null
    modelLabel?: string | null
    toolCallId?: string | null
    now?: number
  }): SwarmTranscriptEvent {
    const createdAt = input.now ?? Date.now()
    const trimmedText = input.text.slice(0, 48_000)
    const res = this.db
      .prepare(
        `INSERT INTO member_events (
           swarm_id, member_name, kind, title, text,
           stream_id, turn_index, status, duration_ms, model_label, tool_call_id,
           created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.swarmId,
        input.memberName,
        input.kind,
        input.title ?? null,
        trimmedText,
        input.streamId ?? null,
        input.turnIndex ?? null,
        input.status ?? 'done',
        input.durationMs ?? null,
        input.modelLabel ?? null,
        input.toolCallId ?? null,
        createdAt,
        createdAt,
      )
    const id = Number(res.lastInsertRowid)
    // Keep ring-buffer bounded per member (latest 300 logical blocks)
    this.db
      .prepare(
        `DELETE FROM member_events
         WHERE swarm_id = ? AND member_name = ? AND id NOT IN (
           SELECT id FROM member_events WHERE swarm_id = ? AND member_name = ? ORDER BY id DESC LIMIT 300
         )`,
      )
      .run(input.swarmId, input.memberName, input.swarmId, input.memberName)
    return {
      id,
      swarmId: input.swarmId,
      memberName: input.memberName,
      kind: input.kind,
      title: input.title ?? null,
      text: trimmedText,
      streamId: input.streamId ?? null,
      turnIndex: input.turnIndex ?? null,
      status: input.status ?? 'done',
      durationMs: input.durationMs ?? null,
      modelLabel: input.modelLabel ?? null,
      toolCallId: input.toolCallId ?? null,
      createdAt,
      updatedAt: createdAt,
    }
  }

  updateTranscriptEventById(
    id: number,
    patch: {
      text?: string
      title?: string | null
      status?: 'streaming' | 'done' | 'error' | null
      durationMs?: number | null
      updatedAt?: number
    },
  ): void {
    const now = patch.updatedAt ?? Date.now()
    if (patch.text !== undefined) {
      this.db
        .prepare(
          `UPDATE member_events
           SET text = ?,
               title = COALESCE(?, title),
               status = COALESCE(?, status),
               duration_ms = COALESCE(?, duration_ms),
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          patch.text.slice(0, 48_000),
          patch.title ?? null,
          patch.status ?? null,
          patch.durationMs ?? null,
          now,
          id,
        )
    } else {
      this.db
        .prepare(
          `UPDATE member_events
           SET title = COALESCE(?, title),
               status = COALESCE(?, status),
               duration_ms = COALESCE(?, duration_ms),
               updated_at = ?
           WHERE id = ?`,
        )
        .run(patch.title ?? null, patch.status ?? null, patch.durationMs ?? null, now, id)
    }
  }

  listTranscriptEvents(
    swarmId: string,
    memberName: string,
    options: { afterId?: number; limit?: number } = {},
  ): SwarmTranscriptEvent[] {
    const afterId = options.afterId ?? 0
    const limit = Math.min(Math.max(options.limit ?? 150, 1), 500)
    const rows = this.db
      .prepare(
        `SELECT id, swarm_id, member_name, kind, title, text,
                stream_id, turn_index, status, duration_ms, model_label, tool_call_id,
                created_at, updated_at
         FROM member_events
         WHERE swarm_id = ? AND member_name = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
      )
      .all(swarmId, memberName, afterId, limit) as Array<{
      id: number
      swarm_id: string
      member_name: string
      kind: SwarmTranscriptEvent['kind']
      title: string | null
      text: string
      stream_id: string | null
      turn_index: number | null
      status: 'streaming' | 'done' | 'error' | null
      duration_ms: number | null
      model_label: string | null
      tool_call_id: string | null
      created_at: number
      updated_at: number | null
    }>
    return rows.map((r) => ({
      id: r.id,
      swarmId: r.swarm_id,
      memberName: r.member_name,
      kind: r.kind,
      title: r.title,
      text: r.text,
      streamId: r.stream_id,
      turnIndex: r.turn_index,
      status: r.status ?? 'done',
      durationMs: r.duration_ms,
      modelLabel: r.model_label,
      toolCallId: r.tool_call_id,
      createdAt: r.created_at,
      updatedAt: r.updated_at ?? r.created_at,
    }))
  }

  private touchSwarm(swarmId: string): void {
    this.db.prepare('UPDATE swarms SET updated_at = ? WHERE id = ?').run(Date.now(), swarmId)
  }

  getRoutingPolicy(): SwarmRoutingPolicy {
    const row = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get('routing_policy') as
      | { value_json: string }
      | undefined
    if (!row) return { allowedBackends: null, coordinatorTarget: null, squadLeadTarget: null }
    const parsed = safeJson<{
      allowedBackends?: unknown
      coordinatorTarget?: unknown
      squadLeadTarget?: unknown
    }>(row.value_json, {})
    const allowedBackends =
      Array.isArray(parsed.allowedBackends) && parsed.allowedBackends.length > 0
        ? (parsed.allowedBackends.map(String) as SwarmBackendKind[])
        : null
    const coordinatorTarget =
      typeof parsed.coordinatorTarget === 'string' && parsed.coordinatorTarget.trim()
        ? parsed.coordinatorTarget.trim()
        : null
    const squadLeadTarget =
      typeof parsed.squadLeadTarget === 'string' && parsed.squadLeadTarget.trim()
        ? parsed.squadLeadTarget.trim()
        : null
    return { allowedBackends, coordinatorTarget, squadLeadTarget }
  }

  setRoutingPolicy(policy: SwarmRoutingPolicy): SwarmRoutingPolicy {
    const clean: SwarmRoutingPolicy = {
      allowedBackends:
        Array.isArray(policy.allowedBackends) && policy.allowedBackends.length > 0
          ? ([...new Set(policy.allowedBackends)] as SwarmBackendKind[])
          : null,
      coordinatorTarget:
        typeof policy.coordinatorTarget === 'string' && policy.coordinatorTarget.trim()
          ? policy.coordinatorTarget.trim()
          : null,
      squadLeadTarget:
        typeof policy.squadLeadTarget === 'string' && policy.squadLeadTarget.trim()
          ? policy.squadLeadTarget.trim()
          : null,
    }
    this.db
      .prepare(
        `INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run('routing_policy', JSON.stringify(clean), Date.now())
    return clean
  }
}

function safeJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function round6(v: number): number {
  return Math.round(v * 1_000_000) / 1_000_000
}
