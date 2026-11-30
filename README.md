# Second Brain

A local-first, Obsidian-compatible knowledge graph and neural memory system designed for real-time human + AI co-editing.

Plain `.md` files in `vault/` are the single source of truth. When you or an AI agent (Antigravity, Claude Code, Claude Desktop) read, write, search, or link notes via the UI, filesystem, or MCP server, the 2D force graph pulses live with actor-attributed animations and streams correlated thought chains in the activity feed.

See [`docs/CONTRACT.md`](docs/CONTRACT.md) for the locked architecture specification, data models, REST/WebSocket schemas, and frontmatter rules.

---

## Quick Start

From PowerShell in `C:\Users\Goktu\obsidian`:

```powershell
.\start.ps1
```

`start.ps1` will:
1. Create `.venv` and install Python dependencies (`backend/requirements.txt` and `mcp_server/requirements.txt`) if missing.
2. Build the frontend SPA (`frontend/dist`) if missing.
3. Launch the backend server (FastAPI + WebSocket + SPA) on **http://localhost:8765**.

---

## MCP Setup (Connect Your AI Clients)

Pre-built configuration files are in [`mcp-configs/`](mcp-configs/). The MCP server automatically spawns the backend in the background if it isn't already running.

### 1. Antigravity (`mcp-configs/antigravity.json`)
Add the server block from [`mcp-configs/antigravity.json`](mcp-configs/antigravity.json) to your Antigravity MCP settings:
```json
{
  "mcpServers": {
    "second-brain": {
      "command": "C:\\Users\\Goktu\\obsidian\\.venv\\Scripts\\python.exe",
      "args": [
        "C:\\Users\\Goktu\\obsidian\\mcp_server\\server.py"
      ],
      "env": {
        "BRAIN_AGENT_NAME": "antigravity"
      }
    }
  }
}
```

### 2. Claude Desktop (`mcp-configs/claude-desktop.json`)
Merge [`mcp-configs/claude-desktop.json`](mcp-configs/claude-desktop.json) into `%APPDATA%\Claude\claude_desktop_config.json`:
```json
{
  "mcpServers": {
    "second-brain": {
      "command": "C:\\Users\\Goktu\\obsidian\\.venv\\Scripts\\python.exe",
      "args": [
        "C:\\Users\\Goktu\\obsidian\\mcp_server\\server.py"
      ],
      "env": {
        "BRAIN_AGENT_NAME": "claude-desktop"
      }
    }
  }
}
```

### 3. Claude Code (`mcp-configs/claude-code.md`)
Run in your terminal:
```powershell
claude mcp add second-brain -e BRAIN_AGENT_NAME=claude-code -- C:\Users\Goktu\obsidian\.venv\Scripts\python.exe C:\Users\Goktu\obsidian\mcp_server\server.py
```

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `BRAIN_PORT` | `8765` | HTTP & WebSocket port (`127.0.0.1` only). |
| `BRAIN_VAULT` | `ROOT/vault` | Path to the markdown vault folder. |
| `BRAIN_EMBEDDER` | `fastembed:BAAI/bge-small-en-v1.5` | Embedding provider (`fastembed:BAAI/bge-small-en-v1.5` or `tfidf`). Automatically falls back to pure-numpy `tfidf` if ONNX / model is unavailable. |
| `BRAIN_LLM` | `null` | Active LLM adapter (`null`, `anthropic`, or `ollama`). |
| `ANTHROPIC_API_KEY` | *(unset)* | API key when `BRAIN_LLM=anthropic`. |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Ollama endpoint when `BRAIN_LLM=ollama`. |
| `OLLAMA_MODEL` | `llama3.1` | Ollama model name when `BRAIN_LLM=ollama`. |
| `BRAIN_AGENT_NAME` | `claude` | Identifier sent by the MCP server (`ai:<BRAIN_AGENT_NAME>`), displayed in UI badges and the live activity stream. |

---

## Adding an LLM Provider or Background Agent

- **LLM Providers** live in `backend/brain/llm/`. Subclass `LLMProvider` from [`backend/brain/llm/base.py`](backend/brain/llm/base.py) (`is_configured()`, `complete()`, `stream()`) and register your provider in [`backend/brain/llm/registry.py`](backend/brain/llm/registry.py).
- **Background Agents** subclass `BackgroundAgent` from [`backend/brain/agents/base.py`](backend/brain/agents/base.py), which provides a pre-configured `VaultService` context emitting mutations as `actor="ai:<agent_name>"` and `source="agent"`.
