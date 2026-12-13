/**
 * 大盘与宿主半边的通道：同源相对路径的 POST 接口和一条事件流。
 * @module dsh-plugin-zn-agent-loop-system/client/api
 */
import { GUARD_HEADER } from './constants.ts'
import type { LoopRun, WorkbenchState } from '../shared/types.ts'

export interface WorkbenchFile {
  readonly path: string
  readonly name: string
  readonly text: string
  readonly truncated: boolean
}

const BASE = '/api/zn-loop'
const headers = { 'content-type': 'application/json', [GUARD_HEADER]: '1' }

async function post<T>(path: string, body: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch(`${BASE}/${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
  const payload = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string } & T
  if (!response.ok || payload.ok === false) throw new Error(payload.error ?? `HTTP ${response.status}`)
  return payload
}

export const api = {
  state: (domain?: string): Promise<{ state: WorkbenchState }> => post('state', domain === undefined ? {} : { domain }),
  start: (domain: string): Promise<{ run: LoopRun }> => post('start', { domain, entry: 'manual' }),
  decide: (input: { domain: string; runId: string; gateId: string; decision: 'approve' | 'reject'; comment?: string }): Promise<{ run: LoopRun }> => post('decide', input),
  resume: (domain: string, runId: string): Promise<{ run: LoopRun }> => post('resume', { domain, runId }),
  cancel: (domain: string, runId: string): Promise<{ run: LoopRun }> => post('cancel', { domain, runId }),
  reload: (): Promise<{ state: WorkbenchState }> => post('reload'),
  file: (domain: string, path: string): Promise<{ file: WorkbenchFile }> => post('file', { domain, path }),

  /**
   * 订阅事件流：每帧是一份全量快照。连接断开时 resolve，由调用方决定要不要重连。
   */
  async openStream(domain: string | undefined, onState: (state: WorkbenchState) => void, signal: AbortSignal): Promise<void> {
    const response = await fetch(`${BASE}/stream`, { method: 'POST', headers, body: JSON.stringify(domain === undefined ? {} : { domain }), signal })
    if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`)
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      // 一帧以空行结束；注释行（心跳）丢弃
      for (let cut = buffer.indexOf('\n\n'); cut >= 0; cut = buffer.indexOf('\n\n')) {
        const frame = buffer.slice(0, cut)
        buffer = buffer.slice(cut + 2)
        const data = frame
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => line.slice('data: '.length))
          .join('')
        if (data === '') continue
        try {
          const parsed = JSON.parse(data) as { type?: string; state?: WorkbenchState }
          if (parsed.type === 'state' && parsed.state !== undefined) onState(parsed.state)
        } catch {
          // 半帧或者坏帧：下一帧会补上全量快照
        }
      }
    }
  },
}
