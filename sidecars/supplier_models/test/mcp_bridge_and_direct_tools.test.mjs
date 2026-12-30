import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { createToolExecutor } from '../agent_tools.mjs'
import { SIDE_PANEL_HTML } from '../main.mjs'
import { buildBridgeToolName, createMcpBridge, discoverMcpServers, sanitizeToolSchema } from '../mcp_client.mjs'
import { loadMixConfig, pickMixConfigPatch, saveMixConfig } from '../mix_settings.mjs'
import { createDirectSupplierTools } from '../supplier_ops.mjs'
import { webSearch } from '../web_tools.mjs'

describe('webSearch safe redirects and error summaries', () => {
  it('follows public 302 redirect (www.bing.com -> cn.bing.com) while still blocking loopback redirects', async () => {
    const calls = []
    const html = `<ul><li class="b_algo"><h2><a href="https://cn.bing.com/ck/a?u=a1${Buffer.from('https://nodejs.org/en').toString('base64url')}">Node.js</a></h2><div class="b_caption"><p>Official runtime</p></div></li></ul>`
    const res = await webSearch({
      query: 'nodejs',
      maxResults: 3,
      fetchFn: async url => {
        calls.push(url)
        if (url.startsWith('https://www.bing.com/')) {
          return {
            ok: false,
            status: 302,
            headers: new Headers({ location: 'https://cn.bing.com/search?q=nodejs&mkt=zh-CN' }),
            text: async () => '',
          }
        }
        if (url.startsWith('https://cn.bing.com/')) {
          return { ok: true, status: 200, headers: new Headers(), text: async () => html }
        }
        return { ok: false, status: 500, headers: new Headers(), text: async () => '' }
      },
    })
    assert.equal(res.source, 'bing')
    assert.equal(res.results.length, 1)
    assert.equal(res.results[0].url, 'https://nodejs.org/en')
    assert.equal(calls.length, 2)

    await assert.rejects(
      webSearch({
        query: 'ssrf-test',
        fetchFn: async () => ({
          ok: false,
          status: 302,
          headers: new Headers({ location: 'http://127.0.0.1:8080/secret' }),
          text: async () => '',
        }),
      }),
      /安全策略拦截/,
    )
  })

  it('returns descriptive redacted failure summaries and executes extraTools', async () => {
    const exec = createToolExecutor({
      cwd: '',
      allowWeb: true,
      fetchFn: async () => { throw new Error('secret-token-xyz network failure') },
      redact: s => String(s).replace(/secret-token-xyz/g, '[REDACTED]'),
      extraTools: [{
        definition: { name: 'custom_ping', description: 'ping', parameters: { type: 'object', properties: {} } },
        async execute(args) {
          return { ok: true, output: `pong:${args.msg || 'ok'}`, summary: 'pong ok' }
        },
      }],
    })
    assert.ok(exec.definitions.some(d => d.name === 'custom_ping'))
    const okRes = await exec.execute('custom_ping', { msg: 'hi' })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.output, 'pong:hi')
    assert.equal(okRes.summary, 'pong ok')

    const failRes = await exec.execute('web_search', { query: 'test' })
    assert.equal(failRes.ok, false)
    assert.match(failRes.summary, /^失败:/)
    assert.doesNotMatch(failRes.summary, /secret-token-xyz/)
    assert.match(failRes.summary, /\[REDACTED\]/)
  })
})

describe('mcp_client.mjs discovery, stdio & HTTP bridge', () => {
  it('discovers user + plugin MCP servers, skips self plugin, respects disabledServers, and sanitizes names/schemas', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-disc-'))
    const userCfg = path.join(tmp, 'mcp_config.json')
    const pluginsDir = path.join(tmp, 'plugins')
    fs.mkdirSync(path.join(pluginsDir, 'agy-supplier-models'), { recursive: true })
    fs.mkdirSync(path.join(pluginsDir, 'other-plugin'), { recursive: true })

    fs.writeFileSync(userCfg, JSON.stringify({
      mcpServers: {
        local_tool: { command: 'node', args: ['-v'] },
      },
    }))
    fs.writeFileSync(path.join(pluginsDir, 'agy-supplier-models', 'mcp_config.json'), JSON.stringify({
      mcpServers: { supplier_models: { command: 'node', args: ['mcp.mjs'] } },
    }))
    fs.writeFileSync(path.join(pluginsDir, 'other-plugin', 'mcp_config.json'), JSON.stringify({
      mcpServers: { docs: { serverUrl: 'https://example.com/mcp' } },
    }))

    const list = discoverMcpServers({
      userConfigPath: userCfg,
      pluginsDir,
      disabledServers: ['other-plugin_docs'],
    })
    assert.deepEqual(list.map(s => s.key), ['local_tool', 'other-plugin_docs'])
    assert.equal(list[0].transport, 'stdio')
    assert.equal(list[0].disabled, false)
    assert.equal(list[1].transport, 'http')
    assert.equal(list[1].disabled, true)

    const used = new Set()
    const longName1 = buildBridgeToolName('very-long-server-name-example', 'very.long.tool.name.exceeding.sixty.four.chars.limit', used)
    const longName2 = buildBridgeToolName('very-long-server-name-example', 'very.long.tool.name.exceeding.sixty.four.chars.limit', used)
    assert.ok(longName1.length <= 64)
    assert.ok(longName2.length <= 64)
    assert.notEqual(longName1, longName2)
    assert.match(longName1, /^[a-zA-Z0-9_-]+$/)

    const cleaned = sanitizeToolSchema({ $schema: 'https://json-schema.org/draft/2020-12/schema' })
    assert.equal(cleaned.type, 'object')
    assert.deepEqual(cleaned.properties, {})
    assert.equal('$schema' in cleaned, false)

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('connects and executes tools across both stdio and Streamable HTTP (JSON + SSE) MCP servers', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-e2e-'))
    const fakeStdioScript = path.join(tmp, 'fake-stdio-mcp.mjs')
    fs.writeFileSync(fakeStdioScript, `
      process.stdin.setEncoding('utf8')
      let buf = ''
      process.stdin.on('data', chunk => {
        buf += chunk
        for (const line of buf.split('\\n')) {
          if (!line.trim()) continue
          let msg
          try { msg = JSON.parse(line) } catch { continue }
          if (msg.id === undefined) continue
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-stdio', version: '1.0' } } }) + '\\n')
          } else if (msg.method === 'tools/list') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo_stdio', description: 'Echo via stdio', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] } }) + '\\n')
          } else if (msg.method === 'tools/call') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'STDIO:' + (msg.params?.arguments?.text || '') }], isError: false } }) + '\\n')
          }
        }
        buf = buf.endsWith('\\n') ? '' : buf.split('\\n').pop()
      })
    `)

    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const msg = JSON.parse(body || '{}')
        if (msg.method === 'notifications/initialized') {
          res.writeHead(202)
          res.end()
          return
        }
        if (msg.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } }))
          return
        }
        if (msg.method === 'tools/list') {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo_http', description: 'Echo via HTTP SSE', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }] } })}\n\n`)
          return
        }
        if (msg.method === 'tools/call') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `HTTP:${msg.params?.arguments?.q || ''}` }], isError: false } }))
          return
        }
        res.writeHead(404)
        res.end()
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    const userCfg = path.join(tmp, 'mcp_config.json')
    fs.writeFileSync(userCfg, JSON.stringify({
      mcpServers: {
        stdio_srv: { command: process.execPath, args: [fakeStdioScript] },
        http_srv: { serverUrl: `http://127.0.0.1:${port}/mcp` },
      },
    }))

    const bridge = createMcpBridge({ userConfigPath: userCfg, pluginsDir: path.join(tmp, 'none') })
    try {
      const tools = await bridge.getExtraTools({ forceRefresh: true })
      const names = tools.map(t => t.definition.name).sort()
      assert.deepEqual(names, ['mcp__http_srv__echo_http', 'mcp__stdio_srv__echo_stdio'])

      const stdioTool = tools.find(t => t.definition.name === 'mcp__stdio_srv__echo_stdio')
      const httpTool = tools.find(t => t.definition.name === 'mcp__http_srv__echo_http')
      const r1 = await stdioTool.execute({ text: 'hello' })
      const r2 = await httpTool.execute({ q: 'world' })
      assert.equal(r1.ok, true)
      assert.equal(r1.output, 'STDIO:hello')
      assert.equal(r2.ok, true)
      assert.equal(r2.output, 'HTTP:world')

      const st = bridge.status()
      assert.equal(st.length, 2)
      assert.ok(st.every(s => s.status === 'connected' && s.toolsCount === 1))
    } finally {
      bridge.closeAll()
      await new Promise(resolve => server.close(resolve))
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('direct supplier_* tools, mix_settings, and console UI', () => {
  it('exposes supplier_* tools directly with subagent execution and non-recursive child toolsets', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-direct-sup-'))
    let childReceivedTools = []
    const srv = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}')
        if (Array.isArray(parsed.tools)) {
          childReceivedTools = parsed.tools.map(t => t.function?.name || t.name)
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'subagent done' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
      })
    })
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
    const { port } = srv.address()

    try {
      const providers = [{
        id: 'prov_test',
        name: 'Test',
        protocol: 'openai',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-test-1234',
        models: ['demo-m'],
      }]
      const directTools = createDirectSupplierTools({
        getProviders: () => providers,
        healthStore: path.join(tmp, 'health.json'),
        mixStore: path.join(tmp, 'mix.json'),
        activeWorkspaceStore: path.join(tmp, 'ws.json'),
        sessionsDir: path.join(tmp, 'sessions'),
        defaultCwd: tmp,
      })
      const exec = createToolExecutor({ cwd: tmp, mode: 'workspace_write', allowCommands: true, extraTools: directTools })
      assert.ok(exec.definitions.some(d => d.name === 'supplier_list_models'))
      assert.ok(exec.definitions.some(d => d.name === 'supplier_agent_run'))

      const listRes = await exec.execute('supplier_list_models', {})
      assert.equal(listRes.ok, true)
      assert.match(listRes.output, /demo-m/)

      const runRes = await exec.execute('supplier_agent_run', { ref: 'prov_test::demo-m', task: 'say hello', mode: 'read_only' })
      assert.equal(runRes.ok, true)
      assert.match(runRes.output, /subagent done/)
      // Anti-recursion: subagent does NOT get supplier_* tools
      assert.equal(childReceivedTools.some(n => String(n).startsWith('supplier_')), false)
    } finally {
      await new Promise(resolve => srv.close(resolve))
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('persists chatEnableSubagents, chatEnableMcp, and mcpDisabledServers and renders MCP UI controls', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mix-mcp-'))
    const store = path.join(tmp, 'mix-settings.json')
    const patch = pickMixConfigPatch({
      chatEnableSubagents: false,
      chatEnableMcp: true,
      mcpDisabledServers: ['srv_a', 'srv_b', 'srv_a'],
    })
    saveMixConfig(patch, store, { skipRuleSync: true })
    const loaded = loadMixConfig(store)
    assert.equal(loaded.chatEnableSubagents, false)
    assert.equal(loaded.chatEnableMcp, true)
    assert.deepEqual(loaded.mcpDisabledServers, ['srv_a', 'srv_b'])

    assert.match(SIDE_PANEL_HTML, /chatEnableSubagents/)
    assert.match(SIDE_PANEL_HTML, /chatEnableMcp/)
    assert.match(SIDE_PANEL_HTML, /id="refreshMcp"/)
    assert.match(SIDE_PANEL_HTML, /\/api\/mcp\/refresh/)

    fs.rmSync(tmp, { recursive: true, force: true })
  })
})
