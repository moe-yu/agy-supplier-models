import { readFileSync } from 'node:fs'
import { redactText } from './provider.mjs'
import { callSupplierTool, SUPPLIER_MCP_TOOLS } from './supplier_ops.mjs'

const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version

function sendMessage(msg, framing = 'line') {
  const json = JSON.stringify(msg)
  if (framing === 'cl') {
    const body = Buffer.from(json, 'utf8')
    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`)
    process.stdout.write(body)
  } else {
    process.stdout.write(`${json}\n`)
  }
}

async function handleRequest(msg, framing) {
  if (!msg || typeof msg !== 'object') return
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== null && msg.id !== undefined
  const method = msg.method
  if (!hasId) return

  try {
    if (method === 'initialize') {
      sendMessage({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'agy-supplier-models', version: VERSION },
        },
      }, framing)
      return
    }
    if (method === 'ping') {
      sendMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, framing)
      return
    }
    if (method === 'tools/list') {
      sendMessage({
        jsonrpc: '2.0',
        id: msg.id,
        result: { tools: SUPPLIER_MCP_TOOLS },
      }, framing)
      return
    }
    if (method === 'tools/call') {
      const toolName = msg.params?.name
      const toolArgs = msg.params?.arguments || {}
      const progressToken = msg.params?._meta?.progressToken
      const onProgress = (progressToken !== undefined && progressToken !== null)
        ? ({ progress, total, message }) => {
          sendMessage({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progressToken, progress, total, message },
          }, framing)
        }
        : undefined
      try {
        const result = await callSupplierTool(toolName, toolArgs, { onProgress })
        sendMessage({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: false,
          },
        }, framing)
      } catch (error) {
        const errText = redactText(error?.message || error)
        sendMessage({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: errText }],
            isError: true,
          },
        }, framing)
      }
      return
    }
    sendMessage({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${method}` },
    }, framing)
  } catch (error) {
    sendMessage({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32603, message: redactText(error?.message || error) },
    }, framing)
  }
}

export function startMcpServer() {
  let buffer = Buffer.alloc(0)
  const drain = () => {
    while (buffer.length > 0) {
      let start = 0
      while (start < buffer.length && (buffer[start] === 0x0d || buffer[start] === 0x0a)) start++
      if (start > 0) buffer = buffer.subarray(start)
      if (!buffer.length) break

      if (buffer.subarray(0, 15).toString('ascii').toLowerCase() === 'content-length:') {
        const sepIdx = buffer.indexOf('\r\n\r\n')
        const lfSepIdx = sepIdx === -1 ? buffer.indexOf('\n\n') : -1
        const headerEnd = sepIdx !== -1 ? sepIdx : lfSepIdx
        const sepLen = sepIdx !== -1 ? 4 : 2
        if (headerEnd === -1) return
        const header = buffer.subarray(0, headerEnd).toString('ascii')
        const m = header.match(/content-length:\s*(\d+)/i)
        if (!m) {
          buffer = buffer.subarray(headerEnd + sepLen)
          continue
        }
        const len = Number(m[1])
        const total = headerEnd + sepLen + len
        if (buffer.length < total) return
        const body = buffer.subarray(headerEnd + sepLen, total).toString('utf8')
        buffer = buffer.subarray(total)
        try {
          void handleRequest(JSON.parse(body), 'cl')
        } catch (err) {
          console.error('[agy-supplier-mcp] invalid Content-Length JSON:', err?.message || err)
        }
        continue
      }

      const nlIdx = buffer.indexOf(0x0a)
      if (nlIdx === -1) return
      const line = buffer.subarray(0, nlIdx).toString('utf8').trim()
      buffer = buffer.subarray(nlIdx + 1)
      if (!line) continue
      try {
        void handleRequest(JSON.parse(line), 'line')
      } catch (err) {
        console.error('[agy-supplier-mcp] invalid JSON line:', err?.message || err)
      }
    }
  }

  process.stdin.on('data', chunk => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])
    drain()
  })
  process.stdin.on('end', () => {
    process.exit(0)
  })
}

startMcpServer()
