/**
 * Файловое хранилище задач/поручений между агентами.
 *
 * tmux используется как канал доставки/пробуждения, а результат задачи
 * хранится в JSON-файле — это даёт надёжный структурированный ответ
 * вместо парсинга экрана TUI.
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export function stateDir(env = process.env) {
  const base = env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state")
  return path.join(base, "opencode", "tmux-agents")
}

export function tasksDir(env = process.env) {
  return path.join(stateDir(env), "tasks")
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function newTaskId() {
  const rand = Math.random().toString(36).slice(2, 6)
  return `task_${Date.now().toString(36)}_${rand}`
}

function taskPath(id, env = process.env) {
  return path.join(tasksDir(env), `${id}.json`)
}

function writeTask(task, env = process.env) {
  ensureDir(tasksDir(env))
  const file = taskPath(task.id, env)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(task, null, 2))
  fs.renameSync(tmp, file)
  return task
}

export function createTask({ from, to, text, title, fromPane, toPane, fromSessionID, timeoutMs, notifyOnReply }, env = process.env) {
  const now = Date.now()
  const task = {
    id: newTaskId(),
    from: from || "unknown",
    to: to || "unknown",
    fromPane: fromPane || "",
    fromSessionID,
    waitUntil: timeoutMs == null ? undefined : now + timeoutMs,
    notifyOnReply,
    toPane: toPane || "",
    title: title || "",
    text: String(text ?? ""),
    status: "pending", // pending | done | failed | cancelled
    result: "",
    error: "",
    createdAt: now,
    updatedAt: now,
  }
  return writeTask(task, env)
}

export function getTask(id, env = process.env) {
  const file = taskPath(id, env)
  if (!fs.existsSync(file)) return null
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

export function resolveTaskId(idOrPrefix, env = process.env) {
  const raw = String(idOrPrefix ?? "").trim()
  if (!raw) return null
  const dir = tasksDir(env)
  if (!fs.existsSync(dir)) return null
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"))
  const ids = files.map((f) => f.slice(0, -5))
  if (ids.includes(raw)) return raw
  const matches = ids.filter((x) => x.startsWith(raw))
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) throw new Error(`неоднозначный task_id "${raw}": ${matches.join(", ")}`)
  return null
}

export function updateTask(idOrPrefix, patch, env = process.env) {
  const id = resolveTaskId(idOrPrefix, env)
  if (!id) throw new Error(`задача "${idOrPrefix}" не найдена`)
  const task = getTask(id, env)
  if (!task) throw new Error(`задача "${id}" не читается`)
  const updated = { ...task, ...patch, id, updatedAt: Date.now() }
  return writeTask(updated, env)
}

export function listTasks({ status, limit = 50 } = {}, env = process.env) {
  const dir = tasksDir(env)
  if (!fs.existsSync(dir)) return []
  const tasks = []
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue
    try {
      const task = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"))
      if (!status || task.status === status) tasks.push(task)
    } catch {
      // skip broken
    }
  }
  tasks.sort(
    (a, b) =>
      (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0) ||
      String(b.id).localeCompare(String(a.id)),
  )
  return tasks.slice(0, Math.min(Math.max(Number(limit) || 50, 1), 500))
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function waitTask(idOrPrefix, { timeoutMs = 120_000, pollMs = 300, deadline = Date.now() + timeoutMs } = {}, env = process.env) {
  for (;;) {
    // если id был префиксом и файл уже есть — resolveTaskId найдёт его
    let id = idOrPrefix
    try {
      id = resolveTaskId(idOrPrefix, env) || idOrPrefix
    } catch {
      id = idOrPrefix
    }
    const remaining = deadline - Date.now()
    const task = getTask(id, env)
    if (task && task.status !== "pending") return { task, timedOut: false }
    if (remaining <= 0) return { task, timedOut: true }
    await sleep(Math.min(pollMs, remaining))
  }
}
