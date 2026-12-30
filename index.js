/**
 * opencode-tmux-agents — tmux-шина для OpenCode V2.
 *
 * Возможности:
 *  - инструменты общения с другими OpenCode-агентами через tmux:
 *      tmux_agents_list / tmux_agents_send / tmux_agents_read
 *  - авто-панели для дочерних (subagent) сессий (в духе opentmux):
 *      session.created (parentID) -> tmux split-window с `opencode --session <id>`
 *      session.idle / session.deleted -> закрытие панели (auto_close)
 *  - ручные viewer-панели: tmux_agents_spawn / tmux_agents_close
 *  - индикация состояния агента в tmux (pane style + @tmux_agents_state):
 *      working / permission / question / done / error
 */

import fs from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { loadConfig } from "./src/config.js"
import {
  listPanes,
  resolveTarget,
  formatPane,
  isAgentPane,
  sendText,
  readPane,
  readVisiblePane,
  spawnViewPane,
  closePane,
  setIndication,
  setName,
  notifyPane,
  launchAgentWindow,
} from "./src/tmux.js"
import { createTask, getTask, updateTask, listTasks, waitTask, resolveTaskId, stateDir } from "./src/tasks.js"
import { assertDelegateAllowed, policyLimits, canDelegate, normalizeName } from "./src/policy.js"
import { upsertAgent, findRegisteredAgent, listRegistry } from "./src/registry.js"
import { namePool, namingPolicy } from "./src/naming.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Состояние на уровне процесса сервера (общее для всех location-инстансов плагина).
const sessionInfo = new Map() // sessionID -> { id, title, directory, parentID }
const trackedPanes = new Map() // sessionID -> { paneId, autoClose }
const pendingSpawns = new Set()
const sessionIdleAt = new Map() // sessionID -> timestamp последнего idle
const sessionBusyAt = new Map() // sessionID -> timestamp последнего busy
let eventsStarted = false
let recoveryDone = false

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function debugLog(message, config) {
  if (!(config?.debug === true || process.env.TMUX_AGENTS_DEBUG === "1")) return
  try {
    fs.appendFileSync(
      "/tmp/opencode/tmux-agents-debug.log",
      `${new Date().toISOString()} ${message}\n`,
    )
  } catch {
    // ignore
  }
}

function rememberSession(info) {
  if (!info?.id) return null
  const merged = {
    id: info.id,
    title: info.title || sessionInfo.get(info.id)?.title || "",
    directory: info.directory || sessionInfo.get(info.id)?.directory || "",
    parentID: info.parentID ?? sessionInfo.get(info.id)?.parentID,
  }
  sessionInfo.set(info.id, merged)
  return merged
}

function findSessionPane(sessionID) {
  const tracked = trackedPanes.get(sessionID)
  if (tracked?.paneId) return tracked.paneId
  let panes = []
  try {
    panes = listPanes()
  } catch {
    return null
  }
  const agentPanes = panes.filter(isAgentPane)
  const byOption = agentPanes.find((p) => p.agentSession === sessionID)
  if (byOption) return byOption.id
  const info = sessionInfo.get(sessionID)
  if (!info) return null
  if (info.title) {
    const exact = agentPanes.find((p) => p.title === `OC | ${info.title}`)
    if (exact) return exact.id
  }
  if (info.directory) {
    const byPath = agentPanes.filter((p) => p.path === info.directory)
    if (byPath.length === 1) return byPath[0].id
    if (byPath.length > 1 && info.title) {
      const byTitle = byPath.find((p) => p.title.includes(info.title))
      if (byTitle) return byTitle.id
    }
  }
  return null
}

async function markPaneState(sessionID, state, ctx, config) {
  if (!config.indicate) return
  if (!sessionInfo.has(sessionID)) {
    try {
      const info = await ctx.session?.get?.({ sessionID })
      if (info) rememberSession(info)
    } catch {
      // ignore
    }
  }
  const paneId = findSessionPane(sessionID)
  debugLog(`indicate session=${sessionID} state=${state} pane=${paneId || "none"} info=${JSON.stringify(sessionInfo.get(sessionID) || null)}`, config)
  if (!paneId) return
  setIndication(paneId, state, config)
}

function spawnPaneForSession(sessionID, { title, config, autoClose, targetPane }) {
  const existing = trackedPanes.get(sessionID)
  if (existing) return existing.paneId
  const result = spawnViewPane({
    sessionID,
    title,
    config,
    targetPane: targetPane || process.env.TMUX_PANE,
  })
  trackedPanes.set(sessionID, { paneId: result.paneId, autoClose: Boolean(autoClose) })
  return result.paneId
}

function closeTrackedSession(sessionID) {
  const tracked = trackedPanes.get(sessionID)
  if (!tracked) return false
  closePane(tracked.paneId)
  trackedPanes.delete(sessionID)
  return true
}

async function handleEvent(event, ctx, config) {
  const type = event?.type || ""
  // V2-события приносят payload в event.data; старый формат — в event.properties.
  const props = event?.data || event?.properties || {}
  debugLog(`event ${type} session=${props.sessionID || props.info?.id || ""}`, config)

  if (type === "session.created" || type === "session.updated") {
    let info = props.info && props.info.id ? props.info : null
    if (!info && props.sessionID) {
      try {
        info = await ctx.session?.get?.({ sessionID: props.sessionID })
      } catch {
        info = null
      }
    }
    if (!info && props.sessionID) {
      info = {
        id: props.sessionID,
        title: "",
        directory: props.location?.directory || props.directory || "",
        parentID: props.parentID,
      }
    }
    info = info ? rememberSession(info) : null
    if (type === "session.created" && info?.parentID && config.auto_spawn) {
      if (!pendingSpawns.has(info.id) && !trackedPanes.has(info.id) && claimOnce(`spawn-${info.id}`)) {
        pendingSpawns.add(info.id)
        try {
          spawnPaneForSession(info.id, {
            title: info.title,
            config,
            autoClose: config.auto_close,
          })
        } catch (error) {
          console.error(`[tmux-agents] spawn pane for ${info.id} failed: ${error?.message || error}`)
        } finally {
          pendingSpawns.delete(info.id)
        }
      }
    }
    return
  }

  if (type === "session.deleted") {
    const id = props.sessionID || props.info?.id
    if (id) {
      closeTrackedSession(id)
      sessionInfo.delete(id)
      sessionIdleAt.delete(id)
      sessionBusyAt.delete(id)
    }
    return
  }

  const sessionID = props.sessionID || props.info?.id
  if (!sessionID) return

  if (type === "session.execution.started") {
    sessionBusyAt.set(sessionID, Date.now())
    await markPaneState(sessionID, "working", ctx, config)
    return
  }

  if (type === "session.execution.succeeded" || type === "session.execution.interrupted") {
    await handleIdle(sessionID, ctx, config)
    return
  }

  if (type === "session.status") {
    const status = props.status?.type
    if (status === "busy") {
      sessionBusyAt.set(sessionID, Date.now())
      await markPaneState(sessionID, "working", ctx, config)
    } else if (status === "idle") await handleIdle(sessionID, ctx, config)
    return
  }

  if (type === "session.idle") {
    await handleIdle(sessionID, ctx, config)
    return
  }

  if (type === "session.error" || type === "session.execution.failed") {
    await markPaneState(sessionID, "error", ctx, config)
    return
  }

  if (type.startsWith("permission.") && type.endsWith("asked")) {
    await markPaneState(sessionID, "permission", ctx, config)
    return
  }
  if (type.startsWith("form.") && type.endsWith("created")) {
    await markPaneState(sessionID, "question", ctx, config)
    return
  }
  if (type.startsWith("question.") && type.endsWith("asked")) {
    await markPaneState(sessionID, "question", ctx, config)
    return
  }
  if (
    (type.startsWith("permission.") || type.startsWith("question.") || type.startsWith("form.")) &&
    (type.endsWith("replied") || type.endsWith("rejected") || type.endsWith("cancelled"))
  ) {
    await markPaneState(sessionID, "working", ctx, config)
  }
}

async function handleIdle(sessionID, ctx, config) {
  sessionIdleAt.set(sessionID, Date.now())
  const tracked = trackedPanes.get(sessionID)
  if (tracked?.autoClose) {
    closeTrackedSession(sessionID)
    return
  }
  if (!sessionInfo.has(sessionID)) {
    try {
      const info = await ctx.session?.get?.({ sessionID })
      if (info) rememberSession(info)
    } catch {
      // ignore
    }
  }
  await markPaneState(sessionID, "done", ctx, config)
}

function loadSkillContent() {
  const skillPath = path.join(__dirname, "skills", "tmux-agents", "SKILL.md")
  if (!fs.existsSync(skillPath)) return null
  const raw = fs.readFileSync(skillPath, "utf8")
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match) return { path: skillPath, content: raw, name: "tmux-agents", description: "" }
  const meta = {}
  for (const line of match[1].split("\n")) {
    const idx = line.indexOf(":")
    if (idx > 0) meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "")
  }
  return {
    path: skillPath,
    content: match[2],
    name: meta.name || "tmux-agents",
    description: meta.description || "",
  }
}

function extractAnswer(before, after, promptText) {
  const clean = (line) =>
    String(line)
      .replace(/[▄█╹▀]+$/g, "")
      .replace(/\s+$/, "")
  const beforeCounts = new Map()
  for (const line of String(before).split("\n")) {
    const key = clean(line).trim()
    if (key) beforeCounts.set(key, (beforeCounts.get(key) || 0) + 1)
  }
  const prompt = String(promptText || "").trim()
  const out = []
  for (const raw of String(after).split("\n")) {
    const line = clean(raw).trim()
    if (!line) continue
    if (prompt && line.includes(prompt)) continue
    if (/^(Build ·|Tokens?:|\+ Tokens:|✓ Server|⦿ UI|Time to first draw|Model ·)/.test(line)) continue
    if (/^[+\-]?\s*\d+ (thought|thoughts|command|commands|step|steps|edit|edits)\b/i.test(line)) continue
    if (/^[┃│╹▀━]+$/.test(line)) continue
    if ((beforeCounts.get(line) || 0) > 0) {
      beforeCounts.set(line, beforeCounts.get(line) - 1)
      continue
    }
    out.push(line.replace(/^[┃│]\s?/, ""))
  }
  return out.filter((x) => x && !/^[+\-]?\s*$/.test(x))
}

function paneToSessionID(pane) {
  if (!pane) return null
  for (const info of sessionInfo.values()) {
    if (pane.agentSession && pane.agentSession === info.id) return info.id
    if (info.title && pane.title === `OC | ${info.title}`) {
      if (!info.directory || pane.path === info.directory) return info.id
    }
  }
  if (pane.path) {
    const byPath = [...sessionInfo.values()].filter((info) => info.directory === pane.path)
    if (byPath.length === 1) return byPath[0].id
  }
  return null
}

async function waitForSessionReply(sessionID, startedAt, timeoutMs) {
  while (Date.now() - startedAt < timeoutMs) {
    await sleep(500)
    const idle = sessionIdleAt.get(sessionID)
    if (idle && idle >= startedAt) {
      await sleep(600)
      const busy = sessionBusyAt.get(sessionID)
      if (!busy || busy <= idle) return true
    }
  }
  return false
}

async function waitForScreenStable(pane, baseline, timeoutMs) {
  const startedAt = Date.now()
  let last = baseline
  let changed = false
  let stableSince = 0
  while (Date.now() - startedAt < timeoutMs) {
    await sleep(1000)
    let current = ""
    try {
      current = readVisiblePane(pane)
    } catch {
      break
    }
    if (current !== baseline) changed = true
    if (current !== last) {
      last = current
      stableSince = Date.now()
    } else if (changed && stableSince && Date.now() - stableSince >= 3000) {
      return true
    }
  }
  return false
}

function currentPaneId(toolCtx) {
  const sid = toolCtx?.sessionID
  if (!sid) return ""
  return findSessionPane(sid) || ""
}

function currentAgentName(ctx, toolCtx) {
  const sid = toolCtx?.sessionID
  if (!sid) return "unknown"
  const pid = findSessionPane(sid)
  if (!pid) return "unknown"
  try {
    const panes = listPanes()
    const pane = panes.find((p) => p.id === pid)
    return pane?.name || pid
  } catch {
    return pid
  }
}

function capsList(pane) {
  return String(pane?.caps || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
}

function checkName(name, panes, self) {
  const key = normalizeName(name)
  if (panes.some((p) => p.id !== self && normalizeName(p.name) === key)) {
    throw new Error(`Имя «${name}» уже занято другой панелью`)
  }
}

function rememberPane(pane) {
  upsertAgent({
    name: pane.name,
    role: pane.role || "",
    capabilities: capsList(pane),
    directory: pane.path,
    title: pane.title,
  })
}

function checkDelegate(config, from, to, text) {
  const pending = listTasks({ status: "pending", limit: 500 })
  assertDelegateAllowed(config?.policy || {}, { from, to, text, pendingTasks: pending })
}

function clampTimeout(config, value, fallback = 300000) {
  const max = policyLimits(config?.policy || {}).max_timeout_ms
  const timeout = Number(value) > 0 ? Number(value) : fallback
  return Math.min(Math.max(timeout, 1000), max)
}

// Разные location могут исполнять delegate и reply в разных экземплярах.
// Решение о способе доставки принимаем по одному и тому же сроку из записи.
async function waitReply(task, pane) {
  const { task: latest } = await waitTask(task.id, { deadline: task.waitUntil })
  const replied = latest && latest.status !== "pending" && latest.completedAt < task.waitUntil
  const value = replied ? latest : task
  return {
    task_id: task.id, to: task.to, pane: pane.id,
    replied: Boolean(replied), timed_out: !replied,
    status: value.status, result: value.result, error: value.error,
  }
}

async function notifyReply(ctx, config, task) {
  if (task.notifyOnReply === false || config.policy?.notify_on_reply === false ||
      task.completedAt < task.waitUntil) return
  if (task.fromSessionID && ctx.session?.synthetic) {
    const id = "msg_" + createHash("sha256").update(`tmux-reply:${task.id}`).digest("hex").slice(0, 24)
    try {
      await ctx.session.synthetic({
        sessionID: task.fromSessionID, id, resume: true,
        description: `tmux-agents: ${task.id} ${task.status}`,
        text: `[tmux-agents result ${task.id}] ${task.status}. ` +
          `Прочитай полный ответ через tmux_agents_tasks({task_id:"${task.id}"}). ` +
          "Сообщи пользователю итог, проверки и блокеры. Это результат, не новое поручение; не вызывай reply.",
      })
      return
    } catch (error) {
      debugLog(`reply ${task.id}: ${error?.message || error}`, config)
    }
  }
  if (task.fromPane) notifyPane(task.fromPane, `tmux-agents: задача ${task.id} ${task.status} от ${task.to}`)
}

function buildTaskMessage(task, from) {
  return (
    `[tmux-agents task ${task.id}] от ${from}\n` +
    `${task.text}\n` +
    `---\n` +
    `Когда выполнишь, вызови инструмент tmux_agents_reply с ` +
    `task_id="${task.id}", status="done" (или "failed") и result="краткий итог/ссылки".`
  )
}

function rosterData(all = false, config = null) {
  const panes = listPanes()
  const shown = all ? panes : panes.filter(isAgentPane)
  return {
    agents: shown
      .map((p) => ({
        pane: p.id,
        name: p.name || "",
        role: p.role || "",
        capabilities: capsList(p),
        state: p.state || "",
        title: p.title || "",
        directory: p.path || "",
        session: p.agentSession || "",
        command: p.command || "",
      }))
      .sort((a, b) => a.pane.localeCompare(b.pane)),
    policy: config
      ? {
          allow_any: config.policy?.allow_any !== false,
          allowed: Array.isArray(config.policy?.allowed) ? config.policy.allowed : [],
          limits: policyLimits(config.policy || {}),
          naming: namingPolicy(config),
        }
      : undefined,
  }
}

async function recoverPendingTasks(ctx, config) {
  if (config?.recover_pending === false) return
  if (!claimOnce(`recovery-${process.pid}`)) return
  const pending = listTasks({ status: "pending", limit: 500 })
  for (const task of pending) {
    try {
      const pane = resolveTarget(task.to)
      if (!pane || !isAgentPane(pane)) continue
      sendText(
        pane,
        `[tmux-agents recovery] Задача ${task.id} от ${task.from} ещё в статусе pending.\n` +
          `${task.text}\n` +
          `---\n` +
          `Если выполнил — вызови tmux_agents_reply({ task_id: "${task.id}", status: "done", result: "..." }); ` +
          `если задача уже не актуальна — status: "failed", error: "cancelled after restart".`,
      )
    } catch (error) {
      console.error(`[tmux-agents] recover task ${task.id} failed: ${error?.message || error}`)
    }
  }
}

async function registerSkill(ctx) {  if (!ctx?.skill || typeof ctx.skill.transform !== "function") return
  const skill = loadSkillContent()
  if (!skill) return
  try {
    await ctx.skill.transform((draft) => {
      draft.add({
        id: "tmux-agents",
        name: skill.name,
        description: skill.description,
        path: skill.path,
        content: skill.content,
      })
    })
  } catch (error) {
    console.error(`[tmux-agents] skill registration failed: ${error?.message || error}`)
  }
}

function registerTools(ctx, config) {
  return ctx.tool.transform((editor) => {
    editor.add({
      name: "tmux_agents_list",
      description:
        "Список tmux-pane с OpenCode-агентами (id pane, команда, заголовок, состояние, каталог). Используй перед отправкой сообщения другому агенту, чтобы найти target.",
      input: {
        type: "object",
        properties: {
          all: { type: "boolean", description: "Показать все pane, не только opencode" },
        },
        additionalProperties: false,
      },
      execute: async (input) => {
        const panes = listPanes()
        const shown = input?.all === true ? panes : panes.filter(isAgentPane)
        const lines = shown.map(formatPane).join("\n")
        const tracked =
          trackedPanes.size > 0
            ? "\n\ntracked pane (авто/ручные viewer):\n" +
              [...trackedPanes.entries()]
                .map(([sid, v]) => `${sid} -> ${v.paneId}${v.autoClose ? " (auto-close)" : ""}`)
                .join("\n")
            : ""
        return {
          content:
            (shown.length ? lines : "tmux pane с opencode не найдены") +
            `\n\nвсего pane: ${panes.length}, показано: ${shown.length}` +
            tracked,
        }
      },
    })

    editor.add({
      name: "tmux_agents_send",
      description:
        "Отправить текстовое сообщение другому OpenCode-агенту в его tmux-pane (send-keys + Enter; многострочно через paste-buffer). target — id pane (%6) или уникальная подстрока его title/path.",
      input: {
        type: "object",
        properties: {
          target: { type: "string", description: "id pane (%6) или уникальная подстрока title/path" },
          text: { type: "string", description: "Текст сообщения/задачи агенту" },
        },
        required: ["target", "text"],
        additionalProperties: false,
      },
      execute: async (input) => {
        const pane = resolveTarget(input?.target)
        sendText(pane, input?.text)
        return {
          content: JSON.stringify(
            { sent: true, pane: pane.id, title: pane.title || "", command: pane.command || "", text: input?.text },
            null,
            2,
          ),
        }
      },
    })

    editor.add({
      name: "tmux_agents_read",
      description:
        "Прочитать экран другого OpenCode-агента из его tmux-pane (capture-pane, включая scrollback). Используй, чтобы узнать, что агент делает, и увидеть его ответ.",
      input: {
        type: "object",
        properties: {
          target: { type: "string", description: "id pane (%6) или уникальная подстрока title/path" },
          lines: { type: "number", description: "Сколько строк с конца (по умолчанию 80, максимум 2000)" },
        },
        required: ["target"],
        additionalProperties: false,
      },
      execute: async (input) => {
        const pane = resolveTarget(input?.target)
        const out = readPane(pane, input?.lines)
        return { content: `pane ${pane.id}${pane.name ? ` [${pane.name}]` : ""} (${pane.title || pane.path || ""})\n---\n${out}` }
      },
    })

    editor.add({
      name: "tmux_agents_name",
      description:
        "Задать/изменить человекочитаемое имя (никнейм) агента/pane: «огонёк», «зеленушка»; роль (coordinator/executor/...) и capabilities (что умеет, через запятую или массивом). После этого по имени/роли работают send/read/ask/close/delegate/fanout. Без target — текущая сессия.",
      input: {
        type: "object",
        properties: {
          name: { type: "string", description: "Имя агента, например Огонёк" },
          role: { type: "string", description: "Роль, например coordinator или executor" },
          capabilities: {
            type: "array",
            items: { type: "string" },
            description: "Список умений/возможностей агента, например [\"coding\", \"review\"]",
          },
          target: { type: "string", description: "id pane / имя / подстрока title/path; по умолчанию — текущая сессия" },
        },
        required: ["name"],
        additionalProperties: false,
      },
      execute: async (input, toolCtx) => {
        const name = String(input?.name || "").trim()
        if (!name) throw new Error("name обязателен")
        let pane
        if (input?.target) {
          pane = resolveTarget(input.target)
        } else {
          const sid = toolCtx?.sessionID
          const pid = sid ? findSessionPane(sid) : null
          if (!pid) throw new Error("не нашёл pane текущей сессии; укажи target")
          pane = resolveTarget(pid)
        }
        const caps = Array.isArray(input?.capabilities)
          ? input.capabilities.map((x) => String(x).trim()).filter(Boolean)
          : input?.capabilities !== undefined
            ? String(input.capabilities)
                .split(",")
                .map((x) => x.trim())
                .filter(Boolean)
            : undefined
        checkName(name, listPanes(), pane.id)
        const saved = setName(pane.id, name, input?.role, caps)
        rememberPane(resolveTarget(pane.id))
        return {
          content: JSON.stringify(
            {
              named: true,
              pane: pane.id,
              name: saved,
              role: input?.role ?? pane.role ?? "",
              capabilities: caps ?? capsList(pane),
            },
            null,
            2,
          ),
        }
      },
    })

    editor.add({
      name: "tmux_agents_delegate",
      description:
        "Надёжное поручение другому агенту по имени/target: создаёт задачу (task_id), шлёт её в tmux-pane и ждёт tmux_agents_reply (структурированный status/result). Возвращает результат задачи или timeout. Исполнитель обязан вызвать tmux_agents_reply({task_id, status, result}).",
      input: {
        type: "object",
        properties: {
          target: { type: "string", description: "Имя агента, id pane (%6) или подстрока title/path" },
          task: { type: "string", description: "Текст поручения/вопроса" },
          title: { type: "string", description: "Краткий заголовок задачи" },
          timeout_ms: { type: "number", description: "Сколько ждать ответа, мс (по умолчанию 300000)" },
        },
        required: ["target", "task"],
        additionalProperties: false,
      },
      execute: async (input, toolCtx) => {
        const pane = resolveTarget(input?.target)
        await populateSessions(ctx)
        const from = currentAgentName(ctx, toolCtx)
        const to = pane.name || pane.id
        checkDelegate(config, from, to, input?.task)
        const timeout = clampTimeout(config, input?.timeout_ms, 300000)
        const task = createTask({
          from,
          to,
          text: input?.task,
          title: input?.title,
          fromPane: currentPaneId(toolCtx),
          fromSessionID: toolCtx?.sessionID,
          timeoutMs: timeout,
          notifyOnReply: config.policy?.notify_on_reply !== false,
          toPane: pane.id,
        })
        sendText(pane, buildTaskMessage(task, from))
        return { content: JSON.stringify({ from, ...await waitReply(task, pane) }, null, 2) }
      },
    })

    editor.add({
      name: "tmux_agents_reply",
      description:
        "Ответить на поручение tmux_agents_delegate: сохранить статус задачи (done/failed) и result. Вызывай, когда получил сообщение `[tmux-agents task <id>] ...` и выполнил его.",
      input: {
        type: "object",
        properties: {
          task_id: { type: "string", description: "ID задачи (полный или префикс)" },
          status: { type: "string", enum: ["done", "failed"], description: "Итог: done или failed (по умолчанию done)" },
          result: { type: "string", description: "Результат/ответ" },
          error: { type: "string", description: "Текст ошибки при status=failed" },
        },
        required: ["task_id"],
        additionalProperties: false,
      },
      execute: async (input) => {
        const status = input?.status === "failed" ? "failed" : "done"
        const id = resolveTaskId(input.task_id)
        const current = id && getTask(id)
        if (!current) throw new Error(`задача "${input.task_id}" не найдена`)
        if (current.status !== "pending") return { content: JSON.stringify(current, null, 2) }
        const updated = updateTask(id, {
          status,
          result: String(input?.result ?? ""),
          error: String(input?.error ?? ""),
          completedAt: Date.now(),
        })
        await notifyReply(ctx, config, updated)
        return { content: JSON.stringify(updated, null, 2) }
      },
    })

    editor.add({
      name: "tmux_agents_fanout",
      description:
        "Разослать одно поручение нескольким исполнителям (targets: имена/pane или capability — все агенты с этим умением). Создаёт по задаче каждому, ждёт ответы и возвращает агрегированный результат.",
      input: {
        type: "object",
        properties: {
          targets: {
            type: "array",
            items: { type: "string" },
            description: "Имена/pane исполнителей (например [\"зеленушка\"])",
          },
          capability: { type: "string", description: "Выбрать всех агентов с этим capability" },
          task: { type: "string", description: "Текст поручения" },
          title: { type: "string", description: "Краткий заголовок задачи" },
          timeout_ms: { type: "number", description: "Сколько ждать ответы, мс" },
        },
        required: ["task"],
        additionalProperties: false,
      },
      execute: async (input, toolCtx) => {
        let panes = []
        if (Array.isArray(input?.targets) && input.targets.length) {
          for (const t of input.targets) panes.push(resolveTarget(t))
        } else if (input?.capability) {
          const cap = normalizeName(input.capability)
          panes = listPanes().filter(
            (p) =>
              isAgentPane(p) &&
              capsList(p)
                .map(normalizeName)
                .includes(cap),
          )
          if (!panes.length) throw new Error(`нет агентов с capability "${input.capability}"`)
        } else {
          throw new Error("нужен targets или capability")
        }
        const unique = [...new Map(panes.map((p) => [p.id, p])).values()]
        await populateSessions(ctx)
        const from = currentAgentName(ctx, toolCtx)
        const fromPane = currentPaneId(toolCtx)
        const timeout = clampTimeout(config, input?.timeout_ms, 300000)
        const jobs = unique.map((pane) => {
          const to = pane.name || pane.id
          checkDelegate(config, from, to, input?.task)
          const task = createTask({
            from,
            to,
            text: input?.task,
            title: input?.title,
            fromPane,
            fromSessionID: toolCtx?.sessionID,
            timeoutMs: timeout,
            notifyOnReply: config.policy?.notify_on_reply !== false,
            toPane: pane.id,
          })
          sendText(pane, buildTaskMessage(task, from))
          return { pane, task }
        })
        const results = await Promise.all(jobs.map(({ pane, task }) => waitReply(task, pane)))
        return {
          content: JSON.stringify(
            {
              from,
              count: results.length,
              replied: results.filter((r) => r.replied).length,
              results,
            },
            null,
            2,
          ),
        }
      },
    })

    editor.add({
      name: "tmux_agents_launch",
      description:
        "Запустить нового OpenCode-агента в tmux. Если пользователь не задал имя, опусти name: плагин выберет свободное имя по политике и вернёт его в name. Для поручений используй возвращённое имя.",
      input: {
        type: "object",
        properties: {
          name: { type: "string", description: "Необязательное имя, явно заданное пользователем" },
          role: { type: "string", description: "Роль (по умолчанию agent)" },
          capabilities: { type: "array", items: { type: "string" }, description: "Умения/возможности" },
          directory: { type: "string", description: "Каталог запуска (по умолчанию — текущий) " },
          command: { type: "string", description: "Команда запуска (по умолчанию opencode)" },
          mode: { type: "string", enum: ["window", "pane"], description: "Новое окно (по умолчанию) или pane" },
          session: { type: "string", description: "tmux-сессия для mode=window (по умолчанию текущая)" },
          init_prompt: { type: "string", description: "Начальное сообщение/задача, отправить агенту после старта" },
        },
        additionalProperties: false,
      },
      execute: async (input, toolCtx) => {
        const directory =
          input?.directory || toolCtx?.directory || ctx?.location?.directory || process.cwd()
        const role = input?.role || "agent"
        const panes = listPanes()
        const name = input?.name?.trim() || namePool(panes, listRegistry(), config).next()
        checkName(name, panes)
        const launched = launchAgentWindow({
          name,
          role,
          capabilities: Array.isArray(input?.capabilities) ? input.capabilities : undefined,
          directory,
          command: input?.command,
          targetSession: input?.session,
          targetPane: process.env.TMUX_PANE,
          mode: input?.mode || "window",
        })
        rememberPane(resolveTarget(launched.paneId))
        if (input?.init_prompt) {
          // Дать TUI подняться, затем отправить стартовую задачу.
          const deadline = Date.now() + 15000
          while (Date.now() < deadline) {
            await sleep(500)
            try {
              const p = listPanes().find((x) => x.id === launched.paneId)
              if (p && isAgentPane(p)) break
            } catch {
              // ignore
            }
          }
          await sleep(1200)
          try {
            sendText(resolveTarget(launched.paneId), input.init_prompt)
          } catch (error) {
            console.error(`[tmux-agents] init_prompt failed: ${error?.message || error}`)
          }
        }
        return {
          content: JSON.stringify(
            {
              launched: true,
              pane: launched.paneId,
              name: launched.name,
              role,
              directory,
              mode: input?.mode || "window",
              init_prompt_sent: Boolean(input?.init_prompt),
            },
            null,
            2,
          ),
        }
      },
    })

    editor.add({
      name: "tmux_agents_init",
      description:
        "Инициализировать/переинициализировать существующий pane как агента: задать имя, роль, capabilities и при желании отправить init_prompt. Удобно для безымянного pane или смены роли.",
      input: {
        type: "object",
        properties: {
          target: { type: "string", description: "Имя, id pane (%2) или подстрока title/path" },
          name: { type: "string", description: "Без name сохраняется текущее имя, для безымянной панели действует политика имён" },
          role: { type: "string", description: "Роль агента" },
          capabilities: { type: "array", items: { type: "string" }, description: "Capabilities" },
          init_prompt: { type: "string", description: "Начальное сообщение/задача" },
        },
        required: ["target"],
        additionalProperties: false,
      },
      execute: async (input) => {
        const panes = listPanes()
        const pane = resolveTarget(input.target, panes)
        const existing = input?.name?.trim() || pane.name
        const identity = existing
          ? { name: existing }
          : paneIdentity(pane, namePool(panes, listRegistry(), config))
        const { name } = identity
        checkName(name, panes, pane.id)
        const role = input?.role ?? identity.role ?? (pane.role || "agent")
        const caps = Array.isArray(input?.capabilities)
          ? input.capabilities
          : input?.capabilities !== undefined
            ? String(input.capabilities)
                .split(",")
                .map((x) => x.trim())
                .filter(Boolean)
            : identity.capabilities
        setName(pane.id, name, role, caps)
        rememberPane(resolveTarget(pane.id))
        if (input?.init_prompt) {
          await sleep(800)
          sendText(resolveTarget(pane.id), input.init_prompt)
        }
        return {
          content: JSON.stringify(
            {
              initialized: true,
              pane: pane.id,
              name,
              role,
              capabilities: caps ?? capsList(pane),
              init_prompt_sent: Boolean(input?.init_prompt),
            },
            null,
            2,
          ),
        }
      },
    })

    editor.add({
      name: "tmux_agents_discover",
      description:
        "Найти безымянные OpenCode-панели, восстановить сохранённые имена или назначить свободные по политике имён. Уже именованные панели сохраняют адреса.",
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: async () => {
        const added = discoverAndRegister(config)
        return {
          content: JSON.stringify({ added, agents: rosterData(false, config).agents }, null, 2),
        }
      },
    })

    editor.add({
      name: "tmux_agents_roster",
      description:
        "Реестр агентов (JSON): pane, имя, роль, capabilities, состояние, title, каталог, сессия + политика делегирования и сводка задач. Используй для выбора исполнителя/проверки, кому можно делегировать.",
      input: {
        type: "object",
        properties: {
          all: { type: "boolean", description: "Включить все pane, не только opencode" },
        },
        additionalProperties: false,
      },
      execute: async (input) => {
        const data = rosterData(Boolean(input?.all), config)
        const tasks = listTasks({ limit: 500 })
        data.tasks = {
          pending: tasks.filter((t) => t.status === "pending").length,
          done: tasks.filter((t) => t.status === "done").length,
          failed: tasks.filter((t) => t.status === "failed").length,
          cancelled: tasks.filter((t) => t.status === "cancelled").length,
        }
        return { content: JSON.stringify(data, null, 2) }
      },
    })

    editor.add({
      name: "tmux_agents_policy",
      description:
        "Показать политику имён (naming), делегирования и лимиты. С target проверяет, разрешено ли поручение.",
      input: {
        type: "object",
        properties: {
          target: { type: "string", description: "Проверить, может ли текущий агент делегировать этому агенту" },
        },
        additionalProperties: false,
      },
      execute: async (input, toolCtx) => {
        const policy = config?.policy || {}
        const out = {
          allow_any: policy.allow_any !== false,
          allowed: Array.isArray(policy.allowed) ? policy.allowed : [],
          limits: policyLimits(policy),
          notify_on_reply: policy.notify_on_reply !== false,
          naming: namingPolicy(config),
        }
        if (input?.target) {
          const pane = resolveTarget(input.target)
          const from = currentAgentName(ctx, toolCtx)
          out.from = from
          out.to = pane.name || pane.id
          out.can_delegate = canDelegate(policy, out.from, out.to)
        }
        return { content: JSON.stringify(out, null, 2) }
      },
    })

    editor.add({
      name: "tmux_agents_cancel",
      description: "Отменить pending-задачу (status=cancelled), например если она устарела или исполнитель недоступен.",
      input: {
        type: "object",
        properties: {
          task_id: { type: "string", description: "ID задачи (полный или префикс)" },
        },
        required: ["task_id"],
        additionalProperties: false,
      },
      execute: async (input) => {
        const updated = updateTask(input.task_id, { status: "cancelled", completedAt: Date.now() })
        return { content: JSON.stringify(updated, null, 2) }
      },
    })

    editor.add({
      name: "tmux_agents_tasks",
      description:
        "По task_id — полный ответ на поручение в JSON. Без task_id — сводка и список с сокращёнными результатами. Фильтр status: pending | done | failed | cancelled.",
      input: {
        type: "object",
        properties: {
          task_id: { type: "string", description: "ID задачи или уникальный префикс" },
          status: { type: "string", description: "Фильтр по статусу: pending | done | failed" },
          limit: { type: "number", description: "Сколько последних задач показать (по умолчанию 20)" },
        },
        additionalProperties: false,
      },
      execute: async (input) => {
        if (input?.task_id) {
          const id = resolveTaskId(input.task_id)
          const task = id && getTask(id)
          if (!task) throw new Error(`задача "${input.task_id}" не найдена`)
          return { content: JSON.stringify(task, null, 2) }
        }
        const all = listTasks({ limit: 500 })
        const counts = {
          pending: all.filter((t) => t.status === "pending").length,
          done: all.filter((t) => t.status === "done").length,
          failed: all.filter((t) => t.status === "failed").length,
          cancelled: all.filter((t) => t.status === "cancelled").length,
        }
        const summary = `pending: ${counts.pending} | done: ${counts.done} | failed: ${counts.failed} | cancelled: ${counts.cancelled}`
        const tasks = listTasks({ status: input?.status, limit: Number(input?.limit) || 20 })
        if (!tasks.length) return { content: summary + "\nзадач нет" }
        const lines = tasks.map((t) => {
          const result = t.result ? ` → ${String(t.result).slice(0, 200)}` : ""
          const err = t.error ? ` ! ${String(t.error).slice(0, 120)}` : ""
          return `${t.id} | ${t.status} | ${t.from} → ${t.to}${t.title ? ` | ${t.title}` : ""}${result}${err}`
        })
        return { content: summary + "\n" + lines.join("\n") }
      },
    })

    editor.add({
      name: "tmux_agents_ask",
      description:
        "Отправить поручение/вопрос агенту в tmux-pane и дождаться ответа (ждёт session.idle сессии, fallback — стабилизация экрана) и вернуть экран с ответом. Удобно для связки координатор → исполнитель по имени (например, «огонёк» → «зеленушка»).",
      input: {
        type: "object",
        properties: {
          target: { type: "string", description: "Имя агента, id pane (%6) или подстрока title/path" },
          text: { type: "string", description: "Поручение/вопрос агенту" },
          timeout_ms: { type: "number", description: "Сколько ждать ответа, мс (по умолчанию 120000)" },
        },
        required: ["target", "text"],
        additionalProperties: false,
      },
      execute: async (input) => {
        const pane = resolveTarget(input?.target)
        await populateSessions(ctx)
        const baseline = readVisiblePane(pane)
        const started = Date.now()
        const timeout = clampTimeout(config, input?.timeout_ms, 120000)
        sendText(pane, input?.text)
        let sid = paneToSessionID(pane)
        // Если pane был на стартовом экране (ещё без сессии) — ждём появления сессии,
        // чтобы дождаться execution.succeeded, а не только стабилизации экрана.
        for (let i = 0; i < 12 && !sid; i += 1) {
          await sleep(300)
          await populateSessions(ctx)
          try {
            const fresh = resolveTarget(pane.id)
            sid = paneToSessionID(fresh)
          } catch {
            break
          }
        }
        let replied = false
        if (sid) replied = await waitForSessionReply(sid, started, timeout)
        if (!replied && !sid) replied = await waitForScreenStable(pane, baseline, timeout)
        await sleep(300)
        const screen = readVisiblePane(pane)
        const answer = extractAnswer(baseline, screen, input?.text)
        const fallback = screen
          .split("\n")
          .map((l) => l.replace(/[▄█╹▀]+$/g, "").trimEnd())
          .filter((l) => l.trim())
          .slice(-15)
        const text = answer.length ? answer.join("\n") : fallback.join("\n")
        return {
          content:
            JSON.stringify(
              {
                target: pane.name || pane.id,
                pane: pane.id,
                sessionID: sid || null,
                replied,
                timeout_ms: timeout,
              },
              null,
              2,
            ) +
            "\n---\n" +
            text,
        }
      },
    })

    editor.add({
      name: "tmux_agents_spawn",
      description:
        "Открыть tmux-pane с live-просмотром сессии OpenCode (`opencode --session <id>`). Без sessionID — для текущей сессии. Возвращает id pane.",
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", description: "ID сессии OpenCode (по умолчанию — текущая)" },
          title: { type: "string", description: "Заголовок pane" },
        },
        additionalProperties: false,
      },
      execute: async (input, toolCtx) => {
        const sessionID = String(input?.sessionID || toolCtx?.sessionID || "").trim()
        if (!sessionID) throw new Error("sessionID обязателен")
        const existing = trackedPanes.get(sessionID)
      if (existing) {
          return { content: JSON.stringify({ paneId: existing.paneId, existing: true, sessionID }, null, 2) }
        }
        const result = spawnViewPane({
          sessionID,
          title: input?.title,
          config,
          targetPane: process.env.TMUX_PANE,
        })
        trackedPanes.set(sessionID, { paneId: result.paneId, autoClose: false })
        return {
          content: JSON.stringify(
            { paneId: result.paneId, existing: result.existing, sessionID },
            null,
            2,
          ),
        }
      },
    })

    editor.add({
      name: "tmux_agents_close",
      description:
        "Закрыть tmux-pane агента/просмотра. target — sessionID (если панель tracked) или id/title/path pane (%6).",
      input: {
        type: "object",
        properties: {
          target: { type: "string", description: "sessionID или target pane (%6 / подстрока title/path)" },
        },
        required: ["target"],
        additionalProperties: false,
      },
      execute: async (input) => {
        const raw = String(input?.target || "").trim()
        if (!raw) throw new Error("target обязателен")
        if (trackedPanes.has(raw)) {
          const tracked = trackedPanes.get(raw)
          const ok = closePane(tracked.paneId)
          trackedPanes.delete(raw)
          return { content: JSON.stringify({ closed: ok, paneId: tracked.paneId, sessionID: raw }, null, 2) }
        }
        const pane = resolveTarget(raw)
        const ok = closePane(pane.id)
        return { content: JSON.stringify({ closed: ok, paneId: pane.id, sessionID: pane.agentSession || null }, null, 2) }
      },
    })
  })
}

async function populateSessions(ctx) {
  try {
    const page = await ctx.session?.list?.({ limit: 200 })
    const items = Array.isArray(page?.data) ? page.data : Array.isArray(page) ? page : []
    for (const info of items) rememberSession(info)
  } catch {
    // ignore
  }
}

function claimOnce(key) {
  try {
    const dir = path.join(stateDir(), "claims")
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, String(key).replace(/[^a-zA-Z0-9._-]/g, "_"))
    const fd = fs.openSync(file, "wx")
    fs.closeSync(fd)
    return true
  } catch {
    return false
  }
}

const DISCOVERY_KEY = "__opencodeTmuxAgentsDiscovery"

function paneIdentity(pane, pool) {
  const reg = findRegisteredAgent({ directory: pane.path, title: pane.title })
  const restored = reg && !pool.active.has(normalizeName(reg.name)) ? reg : null
  return {
    name: restored?.name || pool.next(),
    role: restored?.role || pane.role || "agent",
    capabilities: restored?.capabilities ?? capsList(pane),
    restored: Boolean(restored),
  }
}

function discoverAndRegister(config) {
  if (config?.auto_register === false) return []
  const panes = listPanes()
  const pool = namePool(panes, listRegistry(), config)
  const added = []
  for (const pane of panes.filter(isAgentPane)) {
    if (pane.name) {
      // синхронизируем персистентный реестр (имя/роль/caps/каталог/title)
      rememberPane(pane)
      continue
    }

    const { name, role, capabilities, restored } = paneIdentity(pane, pool)
    try {
      setName(pane.id, name, role, capabilities)
      pool.active.add(normalizeName(name))
      upsertAgent({
        name,
        role,
        capabilities: capabilities || [],
        directory: pane.path,
        title: pane.title,
      })
      added.push({ pane: pane.id, name, role, restored })
      debugLog(`auto-register pane=${pane.id} name=${name} restored=${restored}`, config)
    } catch (error) {
      console.error(`[tmux-agents] auto-register ${pane.id} failed: ${error?.message || error}`)
    }
  }
  return added
}

function startDiscovery(config) {
  if (config?.auto_register === false) return null
  if (globalThis[DISCOVERY_KEY]?.timer) return null
  const interval = Math.max(Number(config?.discover_interval_ms) || 3000, 1000)
  const run = () => {
    try {
      discoverAndRegister(config)
    } catch (error) {
      console.error(`[tmux-agents] discovery failed: ${error?.message || error}`)
    }
  }
  run()
  const timer = setInterval(run, interval)
  if (timer.unref) timer.unref()
  globalThis[DISCOVERY_KEY] = { timer }
  return () => {
    clearInterval(timer)
    if (globalThis[DISCOVERY_KEY]?.timer === timer) delete globalThis[DISCOVERY_KEY]
  }
}

function startEvents(ctx, config) {
  if (eventsStarted) {
    debugLog("startEvents skipped (already started)", config)
    return null
  }
  eventsStarted = true
  debugLog(`startEvents begin eventType=${typeof ctx?.event}`, config)
  const controller = new AbortController()
  // Реальные типы V2-событий потока (session.execution.*, permission.*, form.*).
  const types = [
    "session.created",
    "session.deleted",
    "session.idle",
    "session.status",
    "session.execution.started",
    "session.execution.succeeded",
    "session.execution.failed",
    "session.execution.interrupted",
    "permission.asked",
    "permission.replied",
    "form.created",
    "form.replied",
    "form.cancelled",
  ]
  ;(async () => {
    try {
      debugLog("subscribing to events...", config)
      for await (const event of ctx.event.subscribe({ types, signal: controller.signal })) {
        try {
          await handleEvent(event, ctx, config)
        } catch (error) {
          debugLog(`event handler error: ${error?.message || error}`, config)
          console.error(`[tmux-agents] event ${event?.type} failed: ${error?.message || error}`)
        }
      }
      debugLog("event stream ended", config)
    } catch (error) {
      debugLog(`event subscription failed: ${error?.message || error}`, config)
      if (!controller.signal.aborted) {
        console.error(`[tmux-agents] event subscription failed: ${error?.message || error}`)
      }
    }
  })()
  return () => {
    controller.abort()
    eventsStarted = false
  }
}

export default {
  id: "tmux-agents",
  async setup(ctx) {
    const config = loadConfig(ctx?.options)
    await registerSkill(ctx)
    await registerTools(ctx, config)
    if (process.env.TMUX || config.indicate || config.auto_spawn) {
      await populateSessions(ctx)
      const stopEvents = startEvents(ctx, config)
      const stopDiscovery = startDiscovery(config)
      if (!recoveryDone) {
        recoveryDone = true
        void recoverPendingTasks(ctx, config)
      }
      if (!stopEvents && !stopDiscovery) return
      return () => {
        if (stopEvents) {
          stopEvents()
          recoveryDone = false
        }
        if (stopDiscovery) stopDiscovery()
      }
    }
  },
}

// Для тестов/использования вне плагина
export { handleEvent, rememberSession, sessionInfo, trackedPanes }
