/**
 * Персистентный реестр агентов (имена, роли, capabilities) для восстановления
 * после перезапуска tmux/хоста и переноса на другой хост.
 *
 * Файл: <state>/opencode/tmux-agents/registry.json
 */

import fs from "node:fs"
import path from "node:path"
import { stateDir } from "./tasks.js"
import { normalizeName } from "./policy.js"

export function registryPath(env = process.env) {
  return path.join(stateDir(env), "registry.json")
}

export function readRegistry(env = process.env) {
  const file = registryPath(env)
  try {
    if (!fs.existsSync(file)) return { agents: [] }
    const data = JSON.parse(fs.readFileSync(file, "utf8"))
    return { agents: Array.isArray(data?.agents) ? data.agents : [] }
  } catch {
    return { agents: [] }
  }
}

export function writeRegistry(reg, env = process.env) {
  const file = registryPath(env)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2))
  fs.renameSync(tmp, file)
  return reg
}

export function listRegistry(env = process.env) {
  return readRegistry(env).agents
}

/** Добавить/обновить запись агента (по имени); без изменений файл не перезаписывается. */
export function upsertAgent(entry, env = process.env) {
  const name = String(entry?.name || "").trim()
  if (!name) return null
  const reg = readRegistry(env)
  const next = {
    name,
    role: String(entry?.role || ""),
    capabilities: Array.isArray(entry?.capabilities)
      ? entry.capabilities.map((x) => String(x).trim()).filter(Boolean)
      : [],
    directory: String(entry?.directory || ""),
    title: String(entry?.title || ""),
    updatedAt: Date.now(),
  }
  const idx = reg.agents.findIndex(
    (a) => normalizeName(a.name) === normalizeName(name),
  )
  if (idx >= 0) {
    const prev = reg.agents[idx]
    const changed =
      prev.role !== next.role ||
      prev.directory !== next.directory ||
      prev.title !== next.title ||
      JSON.stringify(prev.capabilities || []) !== JSON.stringify(next.capabilities)
    if (!changed) return prev
    next.createdAt = prev.createdAt || prev.updatedAt || Date.now()
    reg.agents[idx] = next
  } else {
    next.createdAt = next.updatedAt
    reg.agents.push(next)
  }
  writeRegistry(reg, env)
  return next
}

/** Найти сохранённого агента для pane по каталогу и/или title. */
export function findRegisteredAgent({ directory, title }, env = process.env) {
  const agents = readRegistry(env).agents
  if (!agents.length) return null
  const dir = String(directory || "")
  const ttl = String(title || "")
  if (dir && ttl) {
    const exact = agents.find((a) => a.directory === dir && a.title === ttl)
    if (exact) return exact
  }
  if (dir) {
    const byDir = agents.filter((a) => a.directory === dir)
    if (byDir.length === 1) return byDir[0]
    if (byDir.length > 1 && ttl) {
      const byTitle = byDir.find((a) => a.title && ttl.includes(a.title))
      if (byTitle) return byTitle
    }
  }
  return null
}
