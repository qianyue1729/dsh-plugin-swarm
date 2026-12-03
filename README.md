# `dsh-plugin-swarm`

> **Vendor-Neutral Multi-Agent Swarm Orchestration Plugin for DeepSeek Harness (DSH)**
>
> Bring Your Own **APIs & Coding Plans** (OpenAI / Anthropic compatible) **OR** connect your local **CLI & ACP Coding Agents** (Claude Code, Codex, Gemini CLI, OpenCode, ZCode, Antigravity, or any Custom ACP server) into a single collaborative Swarm — with **zero modifications to DSH core**, **zero global config pollution**, **2-level Git Worktree isolation**, **fractal sub-squads**, **0-Token / 0-RAM hibernation**, **2-stage Pareto routing**, and an interactive **Orbital Graph + Live CoT Dashboard**.

---

## English Overview · 中文速览

`dsh-plugin-swarm` turns any DeepSeek Harness (DSH) workspace into a **cross-vendor multi-agent engineering swarm** without locking you into a single model vendor:

| Track | How You Connect | Supported Ecosystem |
| :--- | :--- | :--- |
| **Track 1 · BYO API & Coding Plan (`dsh-in-process`)** | Add any API key / Base URL / Coding Plan in the Dashboard UI (stored locally in `0600` encrypted secrets file) or reuse DSH's configured `ctx.llm` providers. | DeepSeek Official, Anthropic Claude, OpenAI Responses, Zhipu GLM Coding Plan, Volcengine Ark, Moonshot Kimi, Alibaba DashScope (Qwen), OpenRouter, and **any Custom OpenAI / Anthropic-compatible gateway** (LiteLLM, OneAPI, vLLM, Ollama). |
| **Track 2 · CLI & ACP Coding Pilots** | Auto-detects installed CLI / ACP agents on `PATH` and injects an ephemeral stdio MCP Bridge (`lib/mcp-bridge.js`) per turn — **never mutating `~/.claude`, `~/.codex`, or `~/.gemini`**. | **Claude Code CLI**, **OpenAI Codex CLI**, **Gemini CLI (ACP)**, **OpenCode (ACP)**, **ZCode CLI**, **Antigravity (ACP)**, and **any Custom ACP Agent (`custom-acp`)** configured via UI or env vars! |

---

## Architecture

```mermaid
flowchart TB
  User["DSH Web / TUI Session (/swarm)"] --> Coord["Coordinator Agent (L0)"]
  Coord --> Router["2-Stage Pareto Router + Backend Allowlist"]
  Router --> T1["Track 1: In-Process Agentic Loop\n(BYO API / Coding Plans / vLLM / Ollama)"]
  Router --> T2["Track 2: External CLI & ACP Drivers\n(Claude Code / Codex / Gemini / OpenCode / ZCode / Custom ACP)"]
  T1 --> WT["2-Level Git Worktree Isolation\nmain ← squad branch ← member branch"]
  T2 --> MCP["Ephemeral stdio MCP Bridge\n(board_post / board_read / swarm_control / swarm_park)"]
  MCP --> Bus["SQLite Event Store + Channel Firewall (#exec / #main / #squad-*)"]
  Bus --> UI["DSH Right-Sidebar Orbital Graph & Full Workbench\n(Live CoT · Tool Cards · KaTeX · Quotas · Routing Policy)"]
```

---

## Key Features · 核心特性

### 1. Bring Your Own API, Coding Plan, CLI, or ACP (Zero Vendor Lock-In)
- **9+ Built-In API & Coding Plan Presets + Custom Gateway**: DeepSeek, Anthropic, OpenAI, Zhipu GLM Coding Plan, Volcengine Ark, Moonshot Kimi, Alibaba DashScope, OpenRouter, and Custom OpenAI/Anthropic compatible endpoints (vLLM, Ollama, LiteLLM, OneAPI).
- **One-Click `llm-pi-ai` YAML Export**: Export your configured Coding Plans as a standard `@deepseek-ai/dsh-llm-pi-ai` YAML patch so DSH main chat sessions share the same endpoints.
- **Full CLI & ACP Pilot Support**:
  - `claude-code`: `claude -p --output-format stream-json --mcp-config <ephemeral-0700> [--resume]` (supports per-turn `ANTHROPIC_BASE_URL` Coding Plan override!)
  - `codex`: `codex exec --json -c mcp_servers.dsh_swarm=... [resume]`
  - `gemini-cli`: `gemini --acp` (persistent JSON-RPC ACP)
  - `opencode`: `opencode acp` (persistent JSON-RPC ACP)
  - `zcode`: `zcode -p --cwd <worktree> --model <provider/model> --json`
  - `antigravity`: `agy_acp_server` (persistent ACP + OAuth quota probe + system proxy forwarding)
  - **`custom-acp`**: Plug in **any** ACP-compliant coding agent or custom Coding Plan bridge directly from the **Pilots & Quotas** UI (persisted in `~/.dsh/swarm/custom-acp.json`) or via environment variables:
    ```bash
    export DSH_SWARM_CUSTOM_ACP_NAME="My ACP Agent"
    export DSH_SWARM_CUSTOM_ACP_CMD="/path/to/my-acp-agent"
    export DSH_SWARM_CUSTOM_ACP_ARGS="--acp"
    export DSH_SWARM_CUSTOM_ACP_MODELS="pro-coder,fast-coder"
    ```

### 2. Two-Stage Pareto Router, Frontier Flagship Leadership Enforcement & Role-Pinned Routing (`v1.2.0`)
- **Stage 1 (Difficulty Tiering)**: Classifies subtasks into `architect`, `reasoning`, `balanced`, `fast`, or `vision_qa` via an optional local 4B semantic router (`/v1/systemone`) or deterministic offline heuristics.
- **Stage 2 (Pareto Model Selection)**: Combines capability priors, **Online Bayesian EMA calibration** (`[-6, +6]`), USD cost penalty, Coding Plan / quota health preference, and per-provider concurrency bucket spillover.
- **Hierarchical Role Policy (`coordinatorTarget` / `squadLeadTarget` / `allowedBackends`)**:
  - **L0 Coordinator & L1/L2+ MT Squad Leads**: Automatically restricted to **each lab's latest frontier flagship cohort** — **Google** (`gemini-4-carbon`, `gemini-4-argon`, `gemini-4-neon`), **Anthropic** (`claude-opus-5.5`, `claude-fable-5.2`, `claude-sonnet-5.5`), **OpenAI** (`gpt-6.2-astra`, `gpt-6.2-sol`), **DeepSeek** (`deepseek-v4-pro`), **Zhipu GLM** (`glm-5.4`), **Alibaba Qwen** (`qwen4-max`), **Moonshot Kimi** (`kimi-k3.1-pro`), **xAI** (`grok-4.7`) — and optionally pinnable to any specific flagship model in **Pilots & Quotas → Section 0** (or via `DSH_SWARM_COORDINATOR_TARGET` / `DSH_SWARM_SQUAD_LEAD_TARGET`, with automatic same-vendor sibling flagship failover on 429).
  - **Sector Members (Workers & Verifiers)**: Default is **All Ready Engines (`null`)** for free cost/speed-optimal routing inside every sector (e.g. `gemini-4-hydrogen`, `claude-haiku-5.5`, `gpt-6-luna`, `deepseek-flash`, `glm-5.3-flash`, `qwen3.8-flash`, `kimi-k3.1-pro-highspeed`), or optionally narrowed to **CLI / ACP Only**, **API / Coding Plan Only**, or any backend subset via `allowedBackends` / `DSH_SWARM_ALLOWED_BACKENDS`.

### 3. Production Swarm Orchestration Engine
- **Two-Level Git Worktree Isolation**: `main ← swarm/squad-<id> ← swarm/w-<id>-<member>` prevents parallel edits from colliding.
- **Context-Driven Fractal Sub-Squads**: Any Squad Lead can recursively create nested sub-squads (`L0 → L1 → L2 → L3+`) when a subsystem genuinely benefits from isolated context or parallel divide-and-conquer, while avoiding unnecessary fan-out.
- **Channel Firewall & `#seq` Cursors**: Strict separation of `#exec` (Coordinator + Leads), `#main`, and `#squad-<id>`; busy `@mentions` coalesce into a single `pendingWake`.
- **0-Token / 0-RAM Hibernation**: Idle workers park at 0 tokens and evict external OS subprocesses after 60s, resuming seamlessly via `session/load` or `--resume` on the next `@mention`.
- **Resilience Gates**: Automatic 429 failover with cooldown, `2× [reject]` retrospective trigger (`[retro-required]`), interactive write approval gates (`awaiting`), and `readOnly` permission denial for audit/verifier agents.

### 4. Interactive Orbital Graph & Live CoT Workbench
- **Right-Sidebar Companion Dashboard**: Open the **Orbital Graph (星轨图谱)** alongside any DSH conversation; click any node to inspect its live session (Chain-of-Thought, tool calls, streaming Markdown + KaTeX math) and send real-time steering messages.
- **6 Core Tabs**: Live Stream & CoT, Overview & Screenshot Gallery, Board (with KaTeX + Lightbox), Members (with AI Router recommendations + respawn), Orbital / Tree Graph (60fps organic growth replay), and Pilots & Quotas.

---

## Quick Start · 快速安装与使用

### Prerequisites
- **Node.js >= 22.14** (uses built-in `node:sqlite`, zero native C++ build dependencies)
- **Git >= 2.25** (for isolated Git Worktrees)
- **DeepSeek Harness (DSH)** CLI installed

### Install from Source

```bash
git clone https://github.com/qianyue1729/dsh-plugin-swarm.git
cd dsh-plugin-swarm
pnpm install
pnpm run build

# Register plugin into DeepSeek Harness (web profile)
dsh plugin --profile web add "$(pwd)"

# Start DeepSeek Harness Web UI
dsh web --port 4499
```

Or pack a portable `.tgz` archive:

```bash
pnpm run pack:tgz
dsh plugin --profile web add ./dsh-plugin-swarm-1.0.0.tgz
```

### Configure Your Models / Coding Plans / Agents
1. Open the DSH Web UI and click **Swarm** in the top bar → switch to **接入与额度 (Pilots & Quotas)**.
2. **Option A (API / Coding Plan)**: Pick any of the 9 presets (or Custom OpenAI/Anthropic gateway), paste your API key (or reference an env var like `DEEPSEEK_API_KEY` / `ANTHROPIC_API_KEY`), click **保存接入配置** and **测试连通**.
3. **Option B (CLI / ACP Agents)**: Install any supported CLI (`claude`, `codex`, `gemini`, `opencode`, `zcode`) on `PATH`, or fill in the **Custom ACP Agent** form in Section 1.
4. **Optional (Routing Policy)**: In Section 0, leave on **All Ready Engines (默认)** or lock routing to **CLI / ACP Only**, **API / Coding Plan Only**, or any custom subset of backends.
5. Type `/swarm <your engineering goal>` in any DSH chat session!

---

## Security & Zero-Pollution Guarantee · 安全与零污染保证

- **Encrypted Local Secrets (`0600`)**: API keys entered in the UI are stored strictly in `~/.dsh/swarm-secrets.json` with `0600` permissions — never written into project Git repos, Cordis YAML, or logs.
- **Ephemeral CLI Configs (`0700`)**: Temporary MCP & Coding Plan override files are created inside `os.tmpdir()` with `0700` permissions and deleted immediately after each turn. Global `~/.claude`, `~/.codex`, `~/.config/opencode`, and `~/.gemini` files are **never modified**.
- **Read-Only Audit Guard**: Verifier / auditor members run with `capability: 'readOnly'`, enforcing write/shell denial at both the in-process tool sandbox and ACP permission gateway.

---

## Development & Testing

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
```

---

## License

[MIT](./LICENSE)
