import type { AgentEvent, MonitorExecEvent } from './protocol'

export interface PendingExec {
  toolUseSeq: number
  toolCallId: string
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
  pid: number
}

interface PendingProcessToolUse {
  toolUseSeq: number
  toolCallId: string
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
  timedOut?: boolean
}

interface NormalizedToolEvent {
  phase: 'start' | 'update' | 'result'
  toolName?: string
  toolCallId?: string
  payload?: unknown
  isError?: boolean
}

type UnknownRecord = Record<string, unknown>

const pendingExecs = new Map<string, PendingExec>()
const pendingProcessUses = new Map<string, PendingProcessToolUse>()
const pendingExecByToolCallId = new Map<string, string>()
const pendingProcessByToolCallId = new Map<string, string>()
const activeExecs = new Map<string, ActiveExec>()
const activeExecBySessionId = new Map<string, string>()

function mapKey(runId: string, seq: number): string {
  return `${runId}-${seq}`
}

function toolCallLookupKey(runId: string, toolCallId: string): string {
  return `${runId}::${toolCallId}`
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

function normalizeToolCallId(event: AgentEvent, input?: string): string {
  const explicit = input?.trim()
  if (explicit) return explicit
  return `seq-${event.seq}`
}

function sanitizeIdPart(value: string): string {
  return value.replace(/[^A-Za-z0-9._:-]/g, '_')
}

function pidFromToolCallId(toolCallId: string, fallback: number): number {
  const numericTail = /(\d+)(?!.*\d)/.exec(toolCallId)
  if (numericTail?.[1]) {
    const parsed = Number.parseInt(numericTail[1], 10)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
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

  for (const nestedKey of ['result', 'data', 'payload', 'details']) {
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
  const patterns = [
    /sessionId\s*["']?\s*[:=]\s*["']?([A-Za-z0-9._:-]+)/i,
    /session_id\s*["']?\s*[:=]\s*["']?([A-Za-z0-9._:-]+)/i,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match?.[1]) return match[1]
  }
  return undefined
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
  const timedOut = asBoolean(lookupField(structured, 'timedOut'))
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
    timedOut,
  }
}

function extractExecCommand(input: unknown): string {
  if (typeof input === 'string') return input

  const record = asRecord(input)
  if (!record) return 'exec'

  if (typeof record.command === 'string' && record.command.trim()) {
    return record.command
  }

  if (typeof record.cmd === 'string' && record.cmd.trim()) {
    return record.cmd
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

function findPendingExec(runId: string, toolCallId?: string): [string, PendingExec] | undefined {
  if (toolCallId) {
    const mappedKey = pendingExecByToolCallId.get(toolCallLookupKey(runId, toolCallId))
    if (mappedKey) {
      const pending = pendingExecs.get(mappedKey)
      if (pending) return [mappedKey, pending]
    }
  }
  return findLatestPendingExec(runId)
}

function findPendingProcess(runId: string, toolCallId?: string): [string, PendingProcessToolUse] | undefined {
  if (toolCallId) {
    const mappedKey = pendingProcessByToolCallId.get(toolCallLookupKey(runId, toolCallId))
    if (mappedKey) {
      const pending = pendingProcessUses.get(mappedKey)
      if (pending) return [mappedKey, pending]
    }
  }
  return findLatestPendingProcess(runId)
}

function setPendingExec(mapEntryKey: string, pending: PendingExec) {
  pendingExecs.set(mapEntryKey, pending)
  pendingExecByToolCallId.set(toolCallLookupKey(pending.runId, pending.toolCallId), mapEntryKey)
}

function deletePendingExec(mapEntryKey: string, pending?: PendingExec) {
  const existing = pending ?? pendingExecs.get(mapEntryKey)
  if (existing) {
    pendingExecByToolCallId.delete(toolCallLookupKey(existing.runId, existing.toolCallId))
  }
  pendingExecs.delete(mapEntryKey)
}

function setPendingProcess(mapEntryKey: string, pending: PendingProcessToolUse) {
  pendingProcessUses.set(mapEntryKey, pending)
  pendingProcessByToolCallId.set(toolCallLookupKey(pending.runId, pending.toolCallId), mapEntryKey)
}

function deletePendingProcess(mapEntryKey: string, pending?: PendingProcessToolUse) {
  const existing = pending ?? pendingProcessUses.get(mapEntryKey)
  if (existing) {
    pendingProcessByToolCallId.delete(toolCallLookupKey(existing.runId, existing.toolCallId))
  }
  pendingProcessUses.delete(mapEntryKey)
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
    normalized.includes('terminat') ||
    normalized.includes('timeout')
  )
}

function parseBackgroundFlags(input: unknown): {
  background: boolean
  pty: boolean
  yieldMs?: number
  timeout?: number
  workdir?: string
  sessionId?: string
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
  const sessionId = asString(record.sessionId)

  return {
    background,
    pty,
    yieldMs,
    timeout,
    workdir,
    sessionId,
  }
}

function statusFromResult(parsed: ParsedToolResult, isError?: boolean): string | undefined {
  const status = parsed.status?.toLowerCase()
  if (parsed.timedOut || status?.includes('timeout')) {
    return 'timed_out'
  }
  if (status) return status
  if (typeof parsed.exitCode === 'number') {
    return parsed.exitCode === 0 ? 'succeeded' : 'failed'
  }
  if (isError) return 'failed'
  return undefined
}

function handleExecToolUse(
  event: AgentEvent,
  input: unknown,
  toolCallIdRaw?: string
): MonitorExecEvent {
  const command = extractExecCommand(input)
  const flags = parseBackgroundFlags(input)
  const toolCallId = normalizeToolCallId(event, toolCallIdRaw)
  const execId = `exec-tool-${event.runId}-${sanitizeIdPart(toolCallId)}`
  const pid = pidFromToolCallId(toolCallId, event.seq)

  const pendingExec: PendingExec = {
    toolUseSeq: event.seq,
    toolCallId,
    runId: event.runId,
    sessionKey: event.sessionKey,
    command,
    workdir: flags.workdir,
    background: flags.background,
    pty: flags.pty,
    startedAt: event.ts,
    yieldMs: flags.yieldMs,
    timeout: flags.timeout,
    sessionId: flags.sessionId,
    pid,
  }

  setPendingExec(mapKey(event.runId, event.seq), pendingExec)

  return {
    id: `${execId}-started-${event.seq}`,
    execId,
    runId: event.runId,
    pid,
    sessionId: pendingExec.sessionId,
    sessionKey: event.sessionKey,
    eventType: 'started',
    command,
    startedAt: event.ts,
    timestamp: event.ts,
  }
}

function handleProcessToolUse(
  event: AgentEvent,
  input: unknown,
  toolCallIdRaw?: string
): MonitorExecEvent | null {
  const inputRecord = asRecord(input)
  const action = asString(inputRecord?.action)?.toLowerCase()
  if (!action) return null

  const toolCallId = normalizeToolCallId(event, toolCallIdRaw)
  const sessionId = asString(inputRecord?.sessionId)
  const pending: PendingProcessToolUse = {
    toolUseSeq: event.seq,
    toolCallId,
    runId: event.runId,
    sessionKey: event.sessionKey,
    action,
    sessionId,
  }
  setPendingProcess(mapKey(event.runId, event.seq), pending)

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

function handleExecToolResult(
  event: AgentEvent,
  pending: PendingExec,
  parsed: ParsedToolResult,
  isError?: boolean
): MonitorExecEvent | null {
  const execId = `exec-tool-${pending.runId}-${sanitizeIdPart(pending.toolCallId)}`
  const isBackground = pending.background || (pending.yieldMs ?? 0) > 0
  const sessionId = parsed.sessionId ?? pending.sessionId
  const derivedStatus = statusFromResult(parsed, isError)

  const activeExec: ActiveExec = {
    execId,
    runId: pending.runId,
    pid: pending.pid,
    command: pending.command,
    sessionKey: pending.sessionKey,
    startedAt: pending.startedAt,
    sessionId,
  }

  if (isBackground) {
    rememberActiveExec(activeExec, sessionId)

    const shouldComplete =
      parsed.completed === true ||
      (parsed.running === false && (parsed.exitCode != null || isTerminalStatus(parsed.status))) ||
      isTerminalStatus(derivedStatus)

    if (shouldComplete) {
      finalizeActiveExec(execId)
      return {
        id: `${execId}-completed-${event.seq}`,
        execId,
        runId: pending.runId,
        pid: pending.pid,
        sessionId,
        sessionKey: pending.sessionKey,
        eventType: 'completed',
        command: pending.command,
        output: parsed.output,
        stream: parsed.stream,
        durationMs: parsed.durationMs ?? Math.max(0, event.ts - pending.startedAt),
        exitCode: parsed.exitCode ?? (isError ? 1 : undefined),
        status: derivedStatus,
        timestamp: event.ts,
      }
    }

    if (!parsed.output) return null

    return {
      id: `${execId}-output-${event.seq}`,
      execId,
      runId: pending.runId,
      pid: pending.pid,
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
    pid: pending.pid,
    sessionId,
    sessionKey: pending.sessionKey,
    eventType: 'completed',
    command: pending.command,
    output: parsed.output,
    stream: parsed.stream,
    durationMs: parsed.durationMs ?? Math.max(0, event.ts - pending.startedAt),
    exitCode: parsed.exitCode ?? (isError ? 1 : undefined),
    status: derivedStatus,
    timestamp: event.ts,
  }
}

function handleProcessToolResult(
  event: AgentEvent,
  pending: PendingProcessToolUse,
  parsed: ParsedToolResult,
  isError?: boolean
): MonitorExecEvent | null {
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

  const derivedStatus = statusFromResult(parsed, isError)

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
      status: derivedStatus ?? 'terminated',
      timestamp: event.ts,
    }
  }

  const shouldComplete =
    parsed.completed === true ||
    (parsed.running === false && (parsed.exitCode != null || isTerminalStatus(parsed.status))) ||
    isTerminalStatus(derivedStatus)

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
      exitCode: parsed.exitCode ?? (isError ? 1 : undefined),
      status: derivedStatus,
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

function normalizeToolEvent(event: AgentEvent): NormalizedToolEvent | null {
  const data = asRecord(event.data)
  if (!data) return null

  if (event.stream === 'tool') {
    const phase = asString(data.phase)?.toLowerCase()
    const toolName = asString(data.name)?.toLowerCase()
    const toolCallId = asString(data.toolCallId)

    if (phase === 'start') {
      return {
        phase: 'start',
        toolName,
        toolCallId,
        payload: data.args,
      }
    }
    if (phase === 'update') {
      return {
        phase: 'update',
        toolName,
        toolCallId,
        payload: data.partialResult,
        isError: asBoolean(data.isError),
      }
    }
    if (phase === 'result') {
      return {
        phase: 'result',
        toolName,
        toolCallId,
        payload: data.result,
        isError: asBoolean(data.isError),
      }
    }
  }

  const legacyType = asString(data.type)
  if (legacyType === 'tool_use') {
    return {
      phase: 'start',
      toolName: asString(data.name)?.toLowerCase(),
      toolCallId: asString(data.toolCallId) ?? asString(data.toolUseId),
      payload: data.input,
    }
  }

  if (legacyType === 'tool_result') {
    return {
      phase: 'result',
      toolName: asString(data.name)?.toLowerCase(),
      toolCallId: asString(data.toolCallId) ?? asString(data.toolUseId),
      payload: data.result ?? data.content,
      isError: asBoolean(data.isError),
    }
  }

  return null
}

function handleToolStart(event: AgentEvent, tool: NormalizedToolEvent): MonitorExecEvent | null {
  if (tool.toolName === 'exec' || tool.toolName === 'bash') {
    return handleExecToolUse(event, tool.payload, tool.toolCallId)
  }
  if (tool.toolName === 'process') {
    return handleProcessToolUse(event, tool.payload, tool.toolCallId)
  }
  return null
}

function handleToolUpdate(event: AgentEvent, tool: NormalizedToolEvent): MonitorExecEvent | null {
  if (!tool.payload) return null
  const parsed = parseToolResult(tool.payload)

  if (tool.toolName === 'exec' || tool.toolName === 'bash') {
    const pendingExec = findPendingExec(event.runId, tool.toolCallId)
    if (!pendingExec) return null

    const [, pending] = pendingExec
    if (!parsed.output) return null
    const execId = `exec-tool-${pending.runId}-${sanitizeIdPart(pending.toolCallId)}`
    return {
      id: `${execId}-output-${event.seq}`,
      execId,
      runId: pending.runId,
      pid: pending.pid,
      sessionId: parsed.sessionId ?? pending.sessionId,
      sessionKey: pending.sessionKey,
      eventType: 'output',
      stream: parsed.stream,
      output: parsed.output,
      timestamp: event.ts,
    }
  }

  if (tool.toolName === 'process') {
    const pendingProcess = findPendingProcess(event.runId, tool.toolCallId)
    if (!pendingProcess) return null
    return handleProcessToolResult(event, pendingProcess[1], parsed, tool.isError)
  }

  return null
}

function handleToolResult(event: AgentEvent, tool: NormalizedToolEvent): MonitorExecEvent | null {
  const pendingExec = findPendingExec(event.runId, tool.toolCallId)
  const pendingProcess = findPendingProcess(event.runId, tool.toolCallId)
  const parsed = parseToolResult(tool.payload)

  if (tool.toolName === 'process') {
    if (!pendingProcess) return null
    deletePendingProcess(pendingProcess[0], pendingProcess[1])
    return handleProcessToolResult(event, pendingProcess[1], parsed, tool.isError)
  }

  if (tool.toolName === 'exec' || tool.toolName === 'bash') {
    if (!pendingExec) return null
    deletePendingExec(pendingExec[0], pendingExec[1])
    return handleExecToolResult(event, pendingExec[1], parsed, tool.isError)
  }

  if (pendingProcess && (!pendingExec || pendingProcess[1].toolUseSeq > pendingExec[1].toolUseSeq)) {
    deletePendingProcess(pendingProcess[0], pendingProcess[1])
    return handleProcessToolResult(event, pendingProcess[1], parsed, tool.isError)
  }

  if (pendingExec) {
    deletePendingExec(pendingExec[0], pendingExec[1])
    return handleExecToolResult(event, pendingExec[1], parsed, tool.isError)
  }

  if (pendingProcess) {
    deletePendingProcess(pendingProcess[0], pendingProcess[1])
    return handleProcessToolResult(event, pendingProcess[1], parsed, tool.isError)
  }

  return null
}

export function extractExecFromToolEvent(event: AgentEvent): MonitorExecEvent | null {
  const toolEvent = normalizeToolEvent(event)
  if (!toolEvent) return null

  if (toolEvent.phase === 'start') {
    return handleToolStart(event, toolEvent)
  }

  if (toolEvent.phase === 'update') {
    return handleToolUpdate(event, toolEvent)
  }

  if (toolEvent.phase === 'result') {
    return handleToolResult(event, toolEvent)
  }

  return null
}
