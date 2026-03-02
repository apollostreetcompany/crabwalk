import type { AgentEvent, MonitorExecEvent } from './protocol'

export interface PendingExec {
  toolUseSeq: number
  runId: string
  sessionKey?: string
  command: string
  workdir?: string
  background: boolean
  pty: boolean
  startedAt: number
  yieldMs?: number
  timeout?: number
  sessionId?: string
}

interface PendingProcessToolUse {
  toolUseSeq: number
  runId: string
  sessionKey?: string
  action: string
  sessionId?: string
}

interface ActiveExec {
  execId: string
  runId: string
  pid: number
  command: string
  startedAt: number
  sessionKey?: string
  sessionId?: string
}

interface ParsedToolResult {
  rawText: string
  output?: string
  stream?: 'stdout' | 'stderr' | string
  exitCode?: number
  durationMs?: number
  sessionId?: string
  status?: string
  running?: boolean
  completed?: boolean
}

type UnknownRecord = Record<string, unknown>

const pendingExecs = new Map<string, PendingExec>()
const pendingProcessUses = new Map<string, PendingProcessToolUse>()
const activeExecs = new Map<string, ActiveExec>()
const activeExecBySessionId = new Map<string, string>()

function mapKey(runId: string, seq: number): string {
  return `${runId}-${seq}`
}

function asRecord(value: unknown): UnknownRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as UnknownRecord
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const n = Number.parseInt(value, 10)
    if (Number.isFinite(n)) return n
  }
  return undefined
}

function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === 'true') return true
    if (normalized === 'false') return false
  }
  return undefined
}

function extractTextFromUnknown(value: unknown): string {
  if (typeof value === 'string') return value

  if (Array.isArray(value)) {
    const chunks = value
      .map((entry) => extractTextFromUnknown(entry))
      .filter((text) => text.length > 0)
    return chunks.join('')
  }

  const record = asRecord(value)
  if (!record) return ''

  if (typeof record.text === 'string') return record.text
  if (typeof record.content === 'string') return record.content
  if (Array.isArray(record.content)) {
    return record.content
      .map((entry) => extractTextFromUnknown(entry))
      .filter((text) => text.length > 0)
      .join('')
  }

  try {
    return JSON.stringify(record)
  } catch {
    return ''
  }
}

function tryParseJson(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return undefined

  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      return JSON.parse(trimmed)
    } catch {
      return undefined
    }
  }

  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  if (fenced?.[1]) {
    try {
      return JSON.parse(fenced[1])
    } catch {
      return undefined
    }
  }

  return undefined
}

function lookupField(record: UnknownRecord | undefined, field: string): unknown {
  if (!record) return undefined
  if (Object.prototype.hasOwnProperty.call(record, field)) {
    return record[field]
  }

  for (const nestedKey of ['result', 'data', 'payload']) {
    const nested = asRecord(record[nestedKey])
    if (nested && Object.prototype.hasOwnProperty.call(nested, field)) {
      return nested[field]
    }
  }

  return undefined
}

function extractExitCodeFromText(text: string): number | undefined {
  const patterns = [
    /\(Command exited with code\s+(-?\d+)\)/i,
    /Exit code:\s*(-?\d+)/i,
    /"exitCode"\s*:\s*(-?\d+)/i,
    /exitCode\s*[:=]\s*(-?\d+)/i,
  ]

  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (!match?.[1]) continue
    const parsed = Number.parseInt(match[1], 10)
    if (Number.isFinite(parsed)) return parsed
  }

  return undefined
}

function extractSessionIdFromText(text: string): string | undefined {
  const match = /sessionId\s*["']?\s*[:=]\s*["']?([A-Za-z0-9._:-]+)/i.exec(text)
  return match?.[1]
}

function cleanResultOutput(text: string): string {
  if (!text.trim()) return ''

  const lines = text
    .split(/\r?\n/)
    .filter((line) => !/^\s*\(Command exited with code\s+-?\d+\)\s*$/i.test(line))
    .filter((line) => !/^\s*Exit code:\s*-?\d+\s*$/i.test(line))

  return lines.join('\n').trim()
}

function parseToolResult(content: unknown): ParsedToolResult {
  const rawText = extractTextFromUnknown(content)
  const parsedFromContent = asRecord(content)
  const parsedFromText = asRecord(tryParseJson(rawText))
  const structured = parsedFromContent ?? parsedFromText

  const stdout = asString(lookupField(structured, 'stdout'))
  const stderr = asString(lookupField(structured, 'stderr'))
  const directOutput = asString(lookupField(structured, 'output'))

  let output = ''
  let stream: ParsedToolResult['stream'] = 'stdout'

  if (stdout && stderr) {
    output = `${stdout}${stdout.endsWith('\n') ? '' : '\n'}[stderr]\n${stderr}`
    stream = 'stdout'
  } else if (stderr) {
    output = stderr
    stream = 'stderr'
  } else if (stdout) {
    output = stdout
    stream = 'stdout'
  } else if (directOutput) {
    output = directOutput
    stream = 'stdout'
  } else {
    output = cleanResultOutput(rawText)
    stream = 'stdout'
  }

  const exitCode =
    asNumber(lookupField(structured, 'exitCode')) ??
    asNumber(lookupField(structured, 'code')) ??
    extractExitCodeFromText(rawText)

  const durationMs = asNumber(lookupField(structured, 'durationMs'))
  const sessionId = asString(lookupField(structured, 'sessionId')) ?? extractSessionIdFromText(rawText)

  const status = asString(lookupField(structured, 'status'))
  const running = asBoolean(lookupField(structured, 'running'))
  const completed = asBoolean(lookupField(structured, 'completed'))

  return {
    rawText,
    output: output || undefined,
    stream,
    exitCode,
    durationMs,
    sessionId,
    status,
    running,
    completed,
  }
}

function extractExecCommand(input: unknown): string {
  if (typeof input === 'string') return input

  const record = asRecord(input)
  if (!record) return 'exec'

  if (typeof record.command === 'string' && record.command.trim()) {
    return record.command
  }

  if (Array.isArray(record.command)) {
    const command = record.command.map((part) => String(part)).join(' ')
    if (command.trim()) return command
  }

  try {
    return JSON.stringify(record)
  } catch {
    return 'exec'
  }
}

function findLatestPendingExec(runId: string): [string, PendingExec] | undefined {
  let winner: [string, PendingExec] | undefined
  for (const entry of pendingExecs.entries()) {
    if (entry[1].runId !== runId) continue
    if (!winner || entry[1].toolUseSeq > winner[1].toolUseSeq) {
      winner = entry
    }
  }
  return winner
}

function findLatestPendingProcess(runId: string): [string, PendingProcessToolUse] | undefined {
  let winner: [string, PendingProcessToolUse] | undefined
  for (const entry of pendingProcessUses.entries()) {
    if (entry[1].runId !== runId) continue
    if (!winner || entry[1].toolUseSeq > winner[1].toolUseSeq) {
      winner = entry
    }
  }
  return winner
}

function findLatestActiveExecForRun(runId: string): ActiveExec | undefined {
  let winner: ActiveExec | undefined
  for (const exec of activeExecs.values()) {
    if (exec.runId !== runId) continue
    if (!winner || exec.pid > winner.pid) {
      winner = exec
    }
  }
  return winner
}

function rememberActiveExec(exec: ActiveExec, sessionId?: string) {
  const nextExec = {
    ...exec,
    sessionId: sessionId ?? exec.sessionId,
  }
  activeExecs.set(exec.execId, nextExec)
  if (nextExec.sessionId) {
    activeExecBySessionId.set(nextExec.sessionId, nextExec.execId)
  }
}

function finalizeActiveExec(execId: string) {
  const existing = activeExecs.get(execId)
  if (existing?.sessionId) {
    activeExecBySessionId.delete(existing.sessionId)
  }
  activeExecs.delete(execId)
}

function isTerminalStatus(status: string | undefined): boolean {
  if (!status) return false
  const normalized = status.toLowerCase()
  return (
    normalized.includes('complete') ||
    normalized.includes('fail') ||
    normalized.includes('error') ||
    normalized.includes('kill') ||
    normalized.includes('terminat')
  )
}

function parseBackgroundFlags(input: unknown): {
  background: boolean
  pty: boolean
  yieldMs?: number
  timeout?: number
  workdir?: string
} {
  const record = asRecord(input)
  if (!record) {
    return { background: false, pty: false }
  }

  const background = asBoolean(record.background) ?? false
  const pty = asBoolean(record.pty) ?? false
  const yieldMs = asNumber(record.yieldMs)
  const timeout = asNumber(record.timeout)
  const workdir = asString(record.workdir)

  return {
    background,
    pty,
    yieldMs,
    timeout,
    workdir,
  }
}

function handleExecToolUse(event: AgentEvent, data: UnknownRecord): MonitorExecEvent {
  const execInput = data.input
  const command = extractExecCommand(execInput)
  const flags = parseBackgroundFlags(execInput)

  const pendingExec: PendingExec = {
    toolUseSeq: event.seq,
    runId: event.runId,
    sessionKey: event.sessionKey,
    command,
    workdir: flags.workdir,
    background: flags.background,
    pty: flags.pty,
    startedAt: event.ts,
    yieldMs: flags.yieldMs,
    timeout: flags.timeout,
  }

  pendingExecs.set(mapKey(event.runId, event.seq), pendingExec)

  const execId = `exec-tool-${event.runId}-${event.seq}`
  return {
    id: `${execId}-started-${event.seq}`,
    execId,
    runId: event.runId,
    pid: event.seq,
    sessionKey: event.sessionKey,
    eventType: 'started',
    command,
    startedAt: event.ts,
    timestamp: event.ts,
  }
}

function handleProcessToolUse(event: AgentEvent, data: UnknownRecord): MonitorExecEvent | null {
  const input = asRecord(data.input)
  const action = asString(input?.action)?.toLowerCase()
  if (!action) return null

  const sessionId = asString(input?.sessionId)
  const pending: PendingProcessToolUse = {
    toolUseSeq: event.seq,
    runId: event.runId,
    sessionKey: event.sessionKey,
    action,
    sessionId,
  }
  pendingProcessUses.set(mapKey(event.runId, event.seq), pending)

  if (action !== 'kill' || !sessionId) {
    return null
  }

  const activeExecId = activeExecBySessionId.get(sessionId)
  if (!activeExecId) return null

  const active = activeExecs.get(activeExecId)
  if (!active) return null

  finalizeActiveExec(active.execId)

  return {
    id: `${active.execId}-terminated-${event.seq}`,
    execId: active.execId,
    runId: active.runId,
    pid: active.pid,
    sessionId,
    sessionKey: active.sessionKey,
    eventType: 'completed',
    command: active.command,
    durationMs: Math.max(0, event.ts - active.startedAt),
    exitCode: 130,
    status: 'terminated',
    timestamp: event.ts,
  }
}

function handleExecToolResult(event: AgentEvent, pending: PendingExec, parsed: ParsedToolResult): MonitorExecEvent | null {
  const execId = `exec-tool-${pending.runId}-${pending.toolUseSeq}`
  const isBackground = pending.background || (pending.yieldMs ?? 0) > 0
  const sessionId = parsed.sessionId ?? pending.sessionId

  const activeExec: ActiveExec = {
    execId,
    runId: pending.runId,
    pid: pending.toolUseSeq,
    command: pending.command,
    sessionKey: pending.sessionKey,
    startedAt: pending.startedAt,
    sessionId,
  }

  if (isBackground) {
    rememberActiveExec(activeExec, sessionId)

    const shouldComplete =
      parsed.completed === true ||
      (parsed.running === false && (parsed.exitCode != null || isTerminalStatus(parsed.status)))

    if (shouldComplete) {
      finalizeActiveExec(execId)
      return {
        id: `${execId}-completed-${event.seq}`,
        execId,
        runId: pending.runId,
        pid: pending.toolUseSeq,
        sessionId,
        sessionKey: pending.sessionKey,
        eventType: 'completed',
        command: pending.command,
        output: parsed.output,
        stream: parsed.stream,
        durationMs: parsed.durationMs ?? Math.max(0, event.ts - pending.startedAt),
        exitCode: parsed.exitCode,
        status: parsed.status,
        timestamp: event.ts,
      }
    }

    if (!parsed.output) return null

    return {
      id: `${execId}-output-${event.seq}`,
      execId,
      runId: pending.runId,
      pid: pending.toolUseSeq,
      sessionId,
      sessionKey: pending.sessionKey,
      eventType: 'output',
      stream: parsed.stream,
      output: parsed.output,
      timestamp: event.ts,
    }
  }

  finalizeActiveExec(execId)
  return {
    id: `${execId}-completed-${event.seq}`,
    execId,
    runId: pending.runId,
    pid: pending.toolUseSeq,
    sessionId,
    sessionKey: pending.sessionKey,
    eventType: 'completed',
    command: pending.command,
    output: parsed.output,
    stream: parsed.stream,
    durationMs: parsed.durationMs ?? Math.max(0, event.ts - pending.startedAt),
    exitCode: parsed.exitCode,
    status: parsed.status,
    timestamp: event.ts,
  }
}

function handleProcessToolResult(event: AgentEvent, pending: PendingProcessToolUse, parsed: ParsedToolResult): MonitorExecEvent | null {
  const sessionId = pending.sessionId ?? parsed.sessionId

  let active = sessionId
    ? activeExecs.get(activeExecBySessionId.get(sessionId) || '')
    : undefined

  if (!active) {
    active = findLatestActiveExecForRun(pending.runId)
  }

  if (!active) return null

  if (sessionId && !active.sessionId) {
    rememberActiveExec(active, sessionId)
    active = activeExecs.get(active.execId) || active
  }

  if (pending.action === 'kill') {
    finalizeActiveExec(active.execId)
    return {
      id: `${active.execId}-completed-${event.seq}`,
      execId: active.execId,
      runId: active.runId,
      pid: active.pid,
      sessionId: sessionId ?? active.sessionId,
      sessionKey: active.sessionKey,
      eventType: 'completed',
      command: active.command,
      output: parsed.output,
      stream: parsed.stream,
      durationMs: parsed.durationMs ?? Math.max(0, event.ts - active.startedAt),
      exitCode: parsed.exitCode ?? 130,
      status: parsed.status ?? 'terminated',
      timestamp: event.ts,
    }
  }

  const shouldComplete =
    parsed.completed === true ||
    (parsed.running === false && (parsed.exitCode != null || isTerminalStatus(parsed.status))) ||
    isTerminalStatus(parsed.status)

  if (shouldComplete) {
    finalizeActiveExec(active.execId)
    return {
      id: `${active.execId}-completed-${event.seq}`,
      execId: active.execId,
      runId: active.runId,
      pid: active.pid,
      sessionId: sessionId ?? active.sessionId,
      sessionKey: active.sessionKey,
      eventType: 'completed',
      command: active.command,
      output: parsed.output,
      stream: parsed.stream,
      durationMs: parsed.durationMs ?? Math.max(0, event.ts - active.startedAt),
      exitCode: parsed.exitCode,
      status: parsed.status,
      timestamp: event.ts,
    }
  }

  if (!parsed.output) return null

  return {
    id: `${active.execId}-output-${event.seq}`,
    execId: active.execId,
    runId: active.runId,
    pid: active.pid,
    sessionId: sessionId ?? active.sessionId,
    sessionKey: active.sessionKey,
    eventType: 'output',
    stream: parsed.stream,
    output: parsed.output,
    timestamp: event.ts,
  }
}

function handleToolUse(event: AgentEvent, data: UnknownRecord): MonitorExecEvent | null {
  const toolName = asString(data.name)?.toLowerCase()
  if (toolName === 'exec') {
    return handleExecToolUse(event, data)
  }
  if (toolName === 'process') {
    return handleProcessToolUse(event, data)
  }
  return null
}

function handleToolResult(event: AgentEvent, data: UnknownRecord): MonitorExecEvent | null {
  const latestExec = findLatestPendingExec(event.runId)
  const latestProcess = findLatestPendingProcess(event.runId)

  if (!latestExec && !latestProcess) return null

  const parsed = parseToolResult(data.content)

  if (latestProcess && (!latestExec || latestProcess[1].toolUseSeq > latestExec[1].toolUseSeq)) {
    pendingProcessUses.delete(latestProcess[0])
    return handleProcessToolResult(event, latestProcess[1], parsed)
  }

  if (latestExec) {
    pendingExecs.delete(latestExec[0])
    return handleExecToolResult(event, latestExec[1], parsed)
  }

  if (latestProcess) {
    pendingProcessUses.delete(latestProcess[0])
    return handleProcessToolResult(event, latestProcess[1], parsed)
  }

  return null
}

export function extractExecFromToolEvent(event: AgentEvent): MonitorExecEvent | null {
  const data = asRecord(event.data)
  if (!data) return null

  const type = asString(data.type)
  if (type === 'tool_use') {
    return handleToolUse(event, data)
  }
  if (type === 'tool_result') {
    return handleToolResult(event, data)
  }

  return null
}
