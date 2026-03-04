import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

function readPackageName(dir: string): string | null {
  const packageFile = path.join(dir, 'package.json')
  if (!fs.existsSync(packageFile)) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(packageFile, 'utf-8')) as { name?: string }
    return typeof parsed.name === 'string' ? parsed.name : null
  } catch {
    return null
  }
}

function findCrabwalkRoot(startDir: string): string | null {
  let current = path.resolve(startDir)
  while (true) {
    const packageName = readPackageName(current)
    if (packageName === 'crabwalk') {
      return current
    }
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

let cachedDataDir: string | null = null

export function resolveCrabwalkDataDir(): string {
  if (cachedDataDir) return cachedDataDir

  const fromEnv = process.env.CRABWALK_DATA_DIR?.trim()
  if (fromEnv) {
    cachedDataDir = path.resolve(fromEnv)
    return cachedDataDir
  }

  const candidates: string[] = []
  candidates.push(process.cwd())

  if (process.argv[1]) {
    candidates.push(path.dirname(path.resolve(process.argv[1])))
  }

  const moduleDir = path.dirname(fileURLToPath(import.meta.url))
  candidates.push(moduleDir)

  for (const candidate of candidates) {
    const root = findCrabwalkRoot(candidate)
    if (!root) continue
    cachedDataDir = path.join(root, 'data')
    return cachedDataDir
  }

  cachedDataDir = path.resolve(process.cwd(), 'data')
  return cachedDataDir
}
