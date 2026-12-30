import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const PROTOCOL_VERSION = '2024-11-05'
const DEFAULT_INIT_TIMEOUT_MS = 10_000
const DEFAULT_CALL_TIMEOUT_MS = 60_000
const MAX_TOOL_OUTPUT_CHARS = 32_000
const MAX_TOOL_NAME_LEN = 64

export function defaultMcpPaths() {
  const base = process.env.AGY_GEMINI_CONFIG_DIR || path.join(homedir(), '.gemini', 'config')
  return {
    userConfigPath: process.env.AGY_MCP_CONFIG_PATH || path.join(base, 'mcp_config.json'),
    pluginsDir: process.env.AGY_PLUGINS_DIR || path.join(base, 'plugins'),
  }
}

function readJsonSafe(filePath) {
  try {
    if (!filePath || !existsSync(filePath)) return null
    const raw = readFileSync(filePath, 'utf8').trim()
    if (!raw) return null
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function sanitizeIdent(raw, fallback = 'x') {
  const clean = String(raw || '').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '')
  return clean || fallback
}

export function buildBridgeToolName(serverKey, toolName, usedNames = new Set()) {
  const srv = sanitizeIdent(serverKey, 'srv')
  const tn = sanitizeIdent(toolName, 'tool')
  let candidate = `mcp__${srv}__${tn}`
  if (candidate.length > MAX_TOOL_NAME_LEN) {
    const hash = createHash('sha1').update(`${serverKey}:${toolName}`).digest('hex').slice(0, 6)
    const maxBody = MAX_TOOL_NAME_LEN - 7
    candidate = `${candidate.slice(0, maxBody)}_${hash}`
  }
  if (!usedNames.has(candidate)) {
    usedNames.add(candidate)
    return candidate
  }
  let idx = 2
  while (usedNames.has(`${candidate.slice(0, MAX_TOOL_NAME_LEN - 3)}_${idx}`)) idx++
  const unique = `${candidate.slice(0, MAX_TOOL_NAME_LEN - 3)}_${idx}`
  usedNames.add(unique)
  return unique
}

export function sanitizeToolSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} }
  }
  const clean = { ...schema }
  delete clean.$schema
  delete clean.$id
  if (!clean.type) clean.type = 'object'
  if (clean.type === 'object' && (!clean.properties || typeof clean.properties !== 'object')) {
    clean.properties = {}
  }
  return clean
}

export function discoverMcpServers({
  userConfigPath,
  pluginsDir,
  selfPluginName = 'agy-supplier-models',
  disabledServers = [],
} = {}) {
  const defaults = defaultMcpPaths()
  const uPath = userConfigPath ?? defaults.userConfigPath
  const pDir = pluginsDir ?? defaults.pluginsDir
  const disabledSet = new Set((Array.isArray(disabledServers) ? disabledServers : []).map(s => String(s || '').trim()).filter(Boolean))
  const servers = []
  const seenKeys = new Set()

  const addFromMap = (mcpServers, { source, pluginRoot = '', prefix = '' }) => {
    if (!mcpServers || typeof mcpServers !== 'object') return
    for (const [name, cfg] of Object.entries(mcpServers)) {
      if (!cfg || typeof cfg !== 'object') continue
      const key = prefix ? `${prefix}_${name}` : name
      if (seenKeys.has(key)) continue
      seenKeys.add(key)

      const url = String(cfg.serverUrl || cfg.url || '').trim()
      const command = String(cfg.command || '').trim()
      const transport = url ? 'http' : (command ? 'stdio' : '')
      if (!transport) continue

      const disabled = Boolean(cfg.disabled) || disabledSet.has(key) || disabledSet.has(name)
      const args = Array.isArray(cfg.args) ? cfg.args.map(String) : []
      const env = cfg.env && typeof cfg.env === 'object' ? Object.fromEntries(Object.entries(cfg.env).map(([k, v]) => [k, String(v)])) : {}
      const headers = cfg.headers && typeof cfg.headers === 'object' ? Object.fromEntries(Object.entries(cfg.headers).map(([k, v]) => [k, String(v)])) : {}
      const cwd = String(cfg.cwd || pluginRoot || '').trim()

      servers.push({
        key,
        name,
        source,
        transport,
        disabled,
        ...(transport === 'stdio' ? { command, args, env, cwd, pluginRoot } : {}),
        ...(transport === 'http' ? { url, headers } : {}),
      })
    }
  }

  const userCfg = readJsonSafe(uPath)
  if (userCfg?.mcpServers) {
    addFromMap(userCfg.mcpServers, { source: 'user' })
  }

  if (pDir && existsSync(pDir)) {
    let entries = []
    try { entries = readdirSync(pDir).sort() } catch {}
    for (const pluginName of entries) {
      if (selfPluginName && pluginName === selfPluginName) continue
      const pluginRoot = path.join(pDir, pluginName)
      try { if (!statSync(pluginRoot).isDirectory()) continue } catch { continue }
      const pluginMcp = readJsonSafe(path.join(pluginRoot, 'mcp_config.json'))
      if (pluginMcp?.mcpServers) {
        addFromMap(pluginMcp.mcpServers, { source: `plugin:${pluginName}`, pluginRoot, prefix: pluginName })
      }
    }
  }

  return servers
}

function formatMcpCallResult(result) {
  if (!result || typeof result !== 'object') return { ok: true, output: String(result ?? '') }
  const isError = Boolean(result.isError)
  const parts = []
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text)
      } else if (block.type === 'resource' && block.resource) {
        const r = block.resource
        parts.push(r.text ? `[resource ${r.uri || ''}]\n${r.text}` : JSON.stringify(r))
      } else if (block.type === 'image') {
        parts.push(`[image ${block.mimeType || 'image/*'} (${String(block.data || '').length} b64 chars)]`)
      } else {
        parts.push(JSON.stringify(block))
      }
    }
  } else if (result.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent, null, 2))
  } else {
    parts.push(JSON.stringify(result, null, 2))
  }
  let output = parts.join('\n').trim() || (isError ? 'MCP tool returned an error.' : 'OK')
  if (output.length > MAX_TOOL_OUTPUT_CHARS) {
    output = `${output.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n... [truncated at ${MAX_TOOL_OUTPUT_CHARS} chars]`
  }
  return { ok: !isError, output }
}

class StdioMcpConnection {
  constructor(server, { initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS, callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS } = {}) {
    this.server = server
    this.initTimeoutMs = initTimeoutMs
    this.callTimeoutMs = callTimeoutMs
    this.child = null
    this.nextId = 1
    this.pending = new Map()
    this.buffer = Buffer.alloc(0)
    this.ready = false
    this.connecting = null
    this.tools = []
    this.lastError = ''
    this.stderrTail = ''
  }

  _rejectAll(err) {
    for (const [id, p] of this.pending.entries()) {
      clearTimeout(p.timer)
      p.reject(err)
      this.pending.delete(id)
    }
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return
    if (msg.id === undefined || msg.id === null) return
    const p = this.pending.get(msg.id)
    if (!p) return
    clearTimeout(p.timer)
    this.pending.delete(msg.id)
    if (msg.error) {
      p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
    } else {
      p.resolve(msg.result)
    }
  }

  _drain() {
    while (this.buffer.length > 0) {
      let start = 0
      while (start < this.buffer.length && (this.buffer[start] === 0x0d || this.buffer[start] === 0x0a)) start++
      if (start > 0) this.buffer = this.buffer.subarray(start)
      if (!this.buffer.length) break

      if (this.buffer.subarray(0, 15).toString('ascii').toLowerCase() === 'content-length:') {
        const sepIdx = this.buffer.indexOf('\r\n\r\n')
        const lfSepIdx = sepIdx === -1 ? this.buffer.indexOf('\n\n') : -1
        const headerEnd = sepIdx !== -1 ? sepIdx : lfSepIdx
        const sepLen = sepIdx !== -1 ? 4 : 2
        if (headerEnd === -1) return
        const header = this.buffer.subarray(0, headerEnd).toString('ascii')
        const m = header.match(/content-length:\s*(\d+)/i)
        if (!m) {
          this.buffer = this.buffer.subarray(headerEnd + sepLen)
          continue
        }
        const len = Number(m[1])
        const total = headerEnd + sepLen + len
        if (this.buffer.length < total) return
        const body = this.buffer.subarray(headerEnd + sepLen, total).toString('utf8')
        this.buffer = this.buffer.subarray(total)
        try { this._handleMessage(JSON.parse(body)) } catch {}
        continue
      }

      const nlIdx = this.buffer.indexOf(0x0a)
      if (nlIdx === -1) return
      const line = this.buffer.subarray(0, nlIdx).toString('utf8').trim()
      this.buffer = this.buffer.subarray(nlIdx + 1)
      if (!line) continue
      try { this._handleMessage(JSON.parse(line)) } catch {}
    }
  }

  _send(msg) {
    if (!this.child || this.child.killed || !this.child.stdin?.writable) {
      throw new Error(`MCP server "${this.server.key}" is not running`)
    }
    this.child.stdin.write(`${JSON.stringify(msg)}\n`)
  }

  request(method, params = {}, { timeoutMs = this.callTimeoutMs, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('请求已取消'))
        return
      }
      const id = this.nextId++
      const onAbort = () => {
        const p = this.pending.get(id)
        if (!p) return
        clearTimeout(p.timer)
        this.pending.delete(id)
        reject(new Error('请求已取消'))
      }
      const timer = setTimeout(() => {
        this.pending.delete(id)
        signal?.removeEventListener?.('abort', onAbort)
        reject(new Error(`MCP ${this.server.key} ${method} 超时 (${Math.round(timeoutMs / 1000)}s)`))
      }, timeoutMs)
      timer.unref?.()
      if (signal) signal.addEventListener('abort', onAbort, { once: true })

      this.pending.set(id, {
        timer,
        resolve: val => {
          signal?.removeEventListener?.('abort', onAbort)
          resolve(val)
        },
        reject: err => {
          signal?.removeEventListener?.('abort', onAbort)
          reject(err)
        },
      })

      try {
        this._send({ jsonrpc: '2.0', id, method, params })
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        signal?.removeEventListener?.('abort', onAbort)
        reject(err)
      }
    })
  }

  async connect() {
    if (this.ready && this.child && !this.child.killed) return this.tools
    if (this.connecting) return this.connecting

    this.connecting = (async () => {
      this.close()
      this.lastError = ''
      this.stderrTail = ''
      const env = {
        ...process.env,
        ...(this.server.pluginRoot ? { PLUGIN_ROOT: this.server.pluginRoot } : {}),
        ...(this.server.env || {}),
      }
      const child = spawn(this.server.command, this.server.args || [], {
        cwd: this.server.cwd || undefined,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      this.child = child
      child.stdout.on('data', chunk => {
        this.buffer = Buffer.concat([this.buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])
        this._drain()
      })
      child.stderr.on('data', chunk => {
        this.stderrTail = `${this.stderrTail}${String(chunk)}`.slice(-600)
      })
      child.on('error', err => {
        this.ready = false
        this.lastError = err?.message || String(err)
        this._rejectAll(err)
      })
      child.on('exit', (code, sig) => {
        this.ready = false
        const detail = this.stderrTail.trim() ? `: ${this.stderrTail.trim().slice(-200)}` : ''
        const err = new Error(`MCP "${this.server.key}" exited (code=${code}, sig=${sig})${detail}`)
        if (!this.lastError && code !== 0) this.lastError = err.message
        this._rejectAll(err)
        if (this.child === child) this.child = null
      })

      try {
        await this.request('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'agy-supplier-models-bridge', version: '1.0.0' },
        }, { timeoutMs: this.initTimeoutMs })
        try { this._send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) } catch {}
        const listed = await this.request('tools/list', {}, { timeoutMs: this.initTimeoutMs })
        this.tools = Array.isArray(listed?.tools) ? listed.tools : []
        this.ready = true
        return this.tools
      } catch (err) {
        this.lastError = err?.message || String(err)
        this.close()
        throw err
      }
    })().finally(() => {
      this.connecting = null
    })

    return this.connecting
  }

  async callTool(toolName, args = {}, { timeoutMs = this.callTimeoutMs, signal } = {}) {
    if (!this.ready || !this.child || this.child.killed) {
      await this.connect()
    }
    const result = await this.request('tools/call', { name: toolName, arguments: args || {} }, { timeoutMs, signal })
    return formatMcpCallResult(result)
  }

  close() {
    this.ready = false
    const c = this.child
    this.child = null
    this.buffer = Buffer.alloc(0)
    this._rejectAll(new Error(`MCP "${this.server.key}" closed`))
    if (c && !c.killed) {
      try { c.stdin?.end() } catch {}
      try { c.kill() } catch {}
    }
  }
}

function parseSseJsonRpc(text, targetId) {
  let lastMsg = null
  const blocks = String(text || '').split(/\r?\n\r?\n/)
  for (const block of blocks) {
    const dataLines = block.split(/\r?\n/)
      .filter(l => l.startsWith('data:'))
      .map(l => l.slice(5).trim())
      .filter(Boolean)
    if (!dataLines.length) continue
    const payload = dataLines.join('\n')
    if (payload === '[DONE]') continue
    try {
      const parsed = JSON.parse(payload)
      if (parsed && typeof parsed === 'object') {
        if (targetId !== undefined && parsed.id === targetId) return parsed
        lastMsg = parsed
      }
    } catch {}
  }
  return lastMsg
}

class HttpMcpConnection {
  constructor(server, { initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS, callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS, fetchFn = fetch } = {}) {
    this.server = server
    this.initTimeoutMs = initTimeoutMs
    this.callTimeoutMs = callTimeoutMs
    this.fetchFn = fetchFn
    this.nextId = 1
    this.sessionId = ''
    this.ready = false
    this.connecting = null
    this.tools = []
    this.lastError = ''
  }

  async _post(body, { timeoutMs, signal, expectResponse = true } = {}) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.server.headers || {}),
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
    }
    const res = await this.fetchFn(this.server.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: combined,
    })
    const sid = res.headers?.get?.('mcp-session-id')
    if (sid) this.sessionId = sid
    if (!expectResponse && (res.status === 202 || res.status === 204)) return null
    const text = await res.text()
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 240)}`)
    }
    if (!text.trim()) return null
    const ct = (res.headers?.get?.('content-type') || '').toLowerCase()
    const msg = ct.includes('text/event-stream')
      ? parseSseJsonRpc(text, body.id)
      : JSON.parse(text)
    if (!msg) throw new Error('HTTP MCP returned empty JSON-RPC payload')
    if (msg.error) throw new Error(msg.error.message || JSON.stringify(msg.error))
    return msg.result
  }

  async connect() {
    if (this.ready) return this.tools
    if (this.connecting) return this.connecting

    this.connecting = (async () => {
      this.lastError = ''
      try {
        await this._post({
          jsonrpc: '2.0',
          id: this.nextId++,
          method: 'initialize',
          params: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'agy-supplier-models-bridge', version: '1.0.0' },
          },
        }, { timeoutMs: this.initTimeoutMs })

        await this._post({
          jsonrpc: '2.0',
          method: 'notifications/initialized',
          params: {},
        }, { timeoutMs: 4000, expectResponse: false }).catch(() => {})

        const listed = await this._post({
          jsonrpc: '2.0',
          id: this.nextId++,
          method: 'tools/list',
          params: {},
        }, { timeoutMs: this.initTimeoutMs })

        this.tools = Array.isArray(listed?.tools) ? listed.tools : []
        this.ready = true
        return this.tools
      } catch (err) {
        this.ready = false
        this.lastError = err?.message || String(err)
        throw err
      }
    })().finally(() => {
      this.connecting = null
    })

    return this.connecting
  }

  async callTool(toolName, args = {}, { timeoutMs = this.callTimeoutMs, signal } = {}) {
    if (!this.ready) await this.connect()
    try {
      const result = await this._post({
        jsonrpc: '2.0',
        id: this.nextId++,
        method: 'tools/call',
        params: { name: toolName, arguments: args || {} },
      }, { timeoutMs, signal })
      return formatMcpCallResult(result)
    } catch (err) {
      if (/session|404|400/i.test(String(err?.message || '')) && this.sessionId) {
        this.sessionId = ''
        this.ready = false
        await this.connect()
        const result = await this._post({
          jsonrpc: '2.0',
          id: this.nextId++,
          method: 'tools/call',
          params: { name: toolName, arguments: args || {} },
        }, { timeoutMs, signal })
        return formatMcpCallResult(result)
      }
      throw err
    }
  }

  close() {
    this.ready = false
    this.sessionId = ''
  }
}

export function createMcpBridge({
  userConfigPath,
  pluginsDir,
  selfPluginName = 'agy-supplier-models',
  initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS,
  callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  fetchFn = fetch,
  log = () => {},
} = {}) {
  const connections = new Map()
  let lastServers = []
  let lastSig = ''
  let lastRefreshAt = 0

  function serverSignature(servers) {
    return JSON.stringify(servers.map(s => ({
      key: s.key,
      transport: s.transport,
      disabled: s.disabled,
      command: s.command,
      args: s.args,
      env: s.env,
      cwd: s.cwd,
      url: s.url,
      headers: s.headers,
    })))
  }

  function syncConnections(servers) {
    const activeKeys = new Set()
    for (const s of servers) {
      if (s.disabled) continue
      activeKeys.add(s.key)
      const existing = connections.get(s.key)
      const sameSpec = existing && JSON.stringify(existing.server) === JSON.stringify(s)
      if (!sameSpec) {
        existing?.close()
        const conn = s.transport === 'http'
          ? new HttpMcpConnection(s, { initTimeoutMs, callTimeoutMs, fetchFn })
          : new StdioMcpConnection(s, { initTimeoutMs, callTimeoutMs })
        connections.set(s.key, conn)
      }
    }
    for (const [key, conn] of connections.entries()) {
      if (!activeKeys.has(key)) {
        conn.close()
        connections.delete(key)
      }
    }
  }

  function discover(disabledServers = []) {
    const servers = discoverMcpServers({ userConfigPath, pluginsDir, selfPluginName, disabledServers })
    const sig = serverSignature(servers)
    if (sig !== lastSig) {
      lastSig = sig
      lastServers = servers
      syncConnections(servers)
    }
    return lastServers
  }

  async function getExtraTools({ disabledServers = [], forceRefresh = false, waitBudgetMs = 2500, signal } = {}) {
    const servers = discover(disabledServers)
    const now = Date.now()
    const shouldRetryErrored = forceRefresh || (now - lastRefreshAt > 30_000)
    lastRefreshAt = now

    const enabledServers = servers.filter(s => !s.disabled)
    const connectTasks = enabledServers.map(async s => {
      const conn = connections.get(s.key)
      if (!conn) return
      if (conn.ready && !forceRefresh) return
      if (conn.lastError && !shouldRetryErrored) return
      try {
        await conn.connect()
      } catch (err) {
        log(`[agy-supplier-mcp-bridge] failed to connect ${s.key}: ${err?.message || err}`)
      }
    })
    if (connectTasks.length) {
      const all = Promise.all(connectTasks)
      if (!forceRefresh && waitBudgetMs > 0) {
        let budgetTimer = null
        const budget = new Promise(resolve => {
          budgetTimer = setTimeout(resolve, waitBudgetMs)
          budgetTimer.unref?.()
        })
        await Promise.race([all, budget])
        if (budgetTimer) clearTimeout(budgetTimer)
      } else {
        await all
      }
    }

    const usedNames = new Set()
    const extraTools = []
    for (const s of enabledServers) {
      const conn = connections.get(s.key)
      if (!conn?.ready || !Array.isArray(conn.tools)) continue
      for (const tool of conn.tools) {
        if (!tool?.name) continue
        const bridgeName = buildBridgeToolName(s.key, tool.name, usedNames)
        extraTools.push({
          serverKey: s.key,
          originalName: tool.name,
          definition: {
            name: bridgeName,
            description: `[MCP:${s.key}] ${String(tool.description || tool.name).trim()}`,
            parameters: sanitizeToolSchema(tool.inputSchema),
          },
          async execute(args = {}, ctx = {}) {
            const res = await conn.callTool(tool.name, args, {
              timeoutMs: callTimeoutMs,
              signal: ctx.signal || signal,
            })
            return {
              ok: res.ok,
              output: res.output,
              summary: res.ok
                ? `${s.key}/${tool.name} (${res.output.length}字)`
                : `失败: ${res.output.replace(/\s+/g, ' ').slice(0, 72)}`,
            }
          },
        })
      }
    }
    return extraTools
  }

  function status({ disabledServers = [] } = {}) {
    const servers = discover(disabledServers)
    return servers.map(s => {
      const conn = connections.get(s.key)
      return {
        key: s.key,
        name: s.name,
        source: s.source,
        transport: s.transport,
        disabled: s.disabled,
        status: s.disabled ? 'disabled' : (conn?.ready ? 'connected' : (conn?.lastError ? 'error' : 'idle')),
        toolsCount: conn?.ready ? (conn.tools?.length || 0) : 0,
        tools: conn?.ready ? (conn.tools || []).map(t => t.name) : [],
        lastError: conn?.lastError || '',
      }
    })
  }

  function closeAll() {
    for (const conn of connections.values()) {
      try { conn.close() } catch {}
    }
    connections.clear()
    lastSig = ''
  }

  return {
    discover,
    getExtraTools,
    status,
    closeAll,
  }
}
