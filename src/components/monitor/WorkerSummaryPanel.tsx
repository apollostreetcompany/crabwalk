import { useMemo, useState } from 'react'
import { ChevronDown, ChevronUp, Clock3, FileText, Logs, PlayCircle } from 'lucide-react'
import type { MonitorAction, MonitorExecProcess, MonitorSession } from '~/integrations/openclaw'

type WorkerType = 'codex' | 'acp' | 'subagent' | 'cron'

interface WorkerSummaryPanelProps {
  sessions: MonitorSession[]
  actions: MonitorAction[]
  execs: MonitorExecProcess[]
}

interface WorkerSummary {
  worker: WorkerType
  sessionCount: number
  actionCount: number
  execCount: number
  latestAt: number
  latestSessionKey?: string
  whatRan: string[]
  changedPaths: string[]
  outputTargets: string[]
  resumable: string
}

const WORKER_ORDER: WorkerType[] = ['codex', 'acp', 'subagent', 'cron']

function workerLabel(worker: WorkerType): string {
  switch (worker) {
    case 'acp':
      return 'ACP'
    case 'subagent':
      return 'Subagent'
    case 'cron':
      return 'Cron'
    default:
      return 'Codex'
  }
}

function classifySession(session: MonitorSession): WorkerType {
  const key = session.key.toLowerCase()
  const agentId = session.agentId.toLowerCase()
  const platform = session.platform.toLowerCase()

  if (platform === 'cron' || key.includes(':cron:')) return 'cron'
  if (session.spawnedBy || platform === 'subagent' || key.includes('subagent')) return 'subagent'
  if (key.includes(':acp:') || agentId.includes('acp')) return 'acp'
  return 'codex'
}

function classifySessionKey(sessionKey: string): WorkerType {
  const lowered = sessionKey.toLowerCase()
  if (lowered.includes(':cron:')) return 'cron'
  if (lowered.includes('subagent')) return 'subagent'
  if (lowered.includes(':acp:')) return 'acp'
  return 'codex'
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/)[0]?.trim() ?? ''
  if (!line) return ''
  if (line.length > 120) return `${line.slice(0, 117)}...`
  return line
}

function extractPathHints(text: string): string[] {
  const matches = text.match(/(?:~\/|\/)[\w./-]+|(?:\b[\w.-]+\/)+[\w.-]+/g) ?? []
  const filtered = matches
    .map((match) => match.trim())
    .filter((match) => match.includes('/'))
    .filter((match) => match.length > 2)
    .filter((match) => !match.startsWith('http://') && !match.startsWith('https://'))
  return Array.from(new Set(filtered)).slice(0, 4)
}

function summarizeWorker(params: {
  worker: WorkerType
  sessions: MonitorSession[]
  actions: MonitorAction[]
  execs: MonitorExecProcess[]
}): WorkerSummary | null {
  const { worker, sessions, actions, execs } = params
  if (sessions.length === 0 && actions.length === 0 && execs.length === 0) return null

  const latestSession = [...sessions].sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0]
  const latestAction = [...actions].sort((a, b) => b.timestamp - a.timestamp)[0]
  const latestExec = [...execs].sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0]

  const latestAt = Math.max(
    latestSession?.lastActivityAt ?? 0,
    latestAction?.timestamp ?? 0,
    latestExec?.lastActivityAt ?? 0
  )

  const whatRan: string[] = []
  for (const exec of [...execs].sort((a, b) => b.lastActivityAt - a.lastActivityAt).slice(0, 2)) {
    const command = firstLine(exec.command) || 'exec'
    whatRan.push(`${exec.status}: ${command}`)
  }
  if (whatRan.length === 0 && latestAction?.content) {
    whatRan.push(firstLine(latestAction.content))
  }
  if (whatRan.length === 0) {
    whatRan.push('No recent activity captured')
  }

  const changedPathSet = new Set<string>()
  for (const action of actions.slice(-20)) {
    if (!action.content) continue
    for (const hint of extractPathHints(action.content)) {
      changedPathSet.add(hint)
      if (changedPathSet.size >= 4) break
    }
    if (changedPathSet.size >= 4) break
  }
  if (changedPathSet.size < 4) {
    for (const exec of execs.slice(-10)) {
      for (const chunk of exec.outputs.slice(-4)) {
        for (const hint of extractPathHints(chunk.text)) {
          changedPathSet.add(hint)
          if (changedPathSet.size >= 4) break
        }
        if (changedPathSet.size >= 4) break
      }
      if (changedPathSet.size >= 4) break
    }
  }

  const runningExecs = execs.filter((exec) => exec.status === 'running')
  const latestSessionKey = latestSession?.key ?? latestAction?.sessionKey ?? latestExec?.sessionKey
  const resumable = runningExecs.length > 0
    ? `${runningExecs.length} running exec(s); resume ${latestSessionKey ?? 'session unavailable'}`
    : `resume ${latestSessionKey ?? 'session unavailable'}`

  const outputTargets = ['data/actions.jsonl', 'logs/server.log']
  if (execs.length > 0) {
    outputTargets.unshift('data/exec-events.jsonl')
  }
  if (latestSessionKey) {
    outputTargets.push(`session:${latestSessionKey}`)
  }

  return {
    worker,
    sessionCount: sessions.length,
    actionCount: actions.length,
    execCount: execs.length,
    latestAt,
    latestSessionKey,
    whatRan,
    changedPaths: Array.from(changedPathSet),
    outputTargets,
    resumable,
  }
}

function formatRelativeTime(timestamp: number): string {
  const diff = Math.max(0, Date.now() - timestamp)
  const seconds = Math.floor(diff / 1000)
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ago`
}

export function WorkerSummaryPanel({ sessions, actions, execs }: WorkerSummaryPanelProps) {
  const [expanded, setExpanded] = useState(true)

  const summaries = useMemo(() => {
    const sessionsByWorker = new Map<WorkerType, MonitorSession[]>()
    for (const session of sessions) {
      const worker = classifySession(session)
      const list = sessionsByWorker.get(worker) ?? []
      list.push(session)
      sessionsByWorker.set(worker, list)
    }

    const actionsByWorker = new Map<WorkerType, MonitorAction[]>()
    for (const action of actions) {
      const worker = classifySessionKey(action.sessionKey)
      const list = actionsByWorker.get(worker) ?? []
      list.push(action)
      actionsByWorker.set(worker, list)
    }

    const execsByWorker = new Map<WorkerType, MonitorExecProcess[]>()
    for (const exec of execs) {
      const worker = classifySessionKey(exec.sessionKey ?? exec.sessionId ?? '')
      const list = execsByWorker.get(worker) ?? []
      list.push(exec)
      execsByWorker.set(worker, list)
    }

    const output: WorkerSummary[] = []
    for (const worker of WORKER_ORDER) {
      const summary = summarizeWorker({
        worker,
        sessions: sessionsByWorker.get(worker) ?? [],
        actions: actionsByWorker.get(worker) ?? [],
        execs: execsByWorker.get(worker) ?? [],
      })
      if (summary) output.push(summary)
    }

    return output.sort((a, b) => b.latestAt - a.latestAt)
  }, [sessions, actions, execs])

  if (summaries.length === 0) return null

  return (
    <div className="absolute left-2 top-2 z-20 w-[360px] max-w-[calc(100%-1rem)]">
      <div className="bg-shell-900/95 border border-shell-700 rounded-lg shadow-xl backdrop-blur-sm">
        <button
          onClick={() => setExpanded((prev) => !prev)}
          className="w-full px-3 py-2 flex items-center justify-between text-left border-b border-shell-800"
        >
          <span className="font-display text-xs uppercase tracking-wide text-shell-300">
            Worker Summaries
          </span>
          {expanded ? (
            <ChevronUp size={14} className="text-shell-400" />
          ) : (
            <ChevronDown size={14} className="text-shell-400" />
          )}
        </button>

        {expanded && (
          <div className="max-h-[320px] overflow-y-auto p-2 space-y-2">
            {summaries.map((summary) => (
              <div key={summary.worker} className="bg-shell-950 border border-shell-800 rounded-md p-2">
                <div className="flex items-center justify-between mb-1.5">
                  <span className="font-display text-xs uppercase tracking-wide text-neon-cyan">
                    {workerLabel(summary.worker)}
                  </span>
                  <span className="font-console text-[11px] text-shell-500">
                    {summary.latestAt > 0 ? formatRelativeTime(summary.latestAt) : 'no activity'}
                  </span>
                </div>

                <div className="font-console text-[11px] text-shell-400 mb-1.5">
                  {summary.sessionCount} sessions · {summary.actionCount} actions · {summary.execCount} execs
                </div>

                <div className="font-console text-[11px] text-shell-300 mb-1">
                  <PlayCircle size={11} className="inline mr-1 text-neon-mint" />
                  {summary.whatRan[0]}
                </div>

                <div className="font-console text-[11px] text-shell-300 mb-1">
                  <FileText size={11} className="inline mr-1 text-neon-peach" />
                  {summary.changedPaths.length > 0
                    ? summary.changedPaths.join(' · ')
                    : 'No file/path references detected'}
                </div>

                <div className="font-console text-[11px] text-shell-300 mb-1">
                  <Logs size={11} className="inline mr-1 text-pastel-sky" />
                  {summary.outputTargets.join(' · ')}
                </div>

                <div className="font-console text-[11px] text-shell-300">
                  <Clock3 size={11} className="inline mr-1 text-neon-lavender" />
                  {summary.resumable}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
