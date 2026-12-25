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
  spawnViewPane,
  closePane,
  setIndication,
  setName,
} from "./src/tmux.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Состояние на уровне процесса сервера (общее для всех location-инстансов плагина).
const sessionInfo = new Map() // sessionID -> { id, title, directory, parentID }
const trackedPanes = new Map() // sessionID -> { paneId, autoClose }
const pendingSpawns = new Set()
const sessionIdleAt = new Map() // sessionID -> timestamp последнего idle
const sessionBusyAt = new Map() // sessionID -> timestamp последнего busy
let eventsStarted = false

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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
  const props = event?.properties || {}

  if (type === "session.created" || type === "session.updated") {
    const info = rememberSession(props.info)
    if (type === "session.created" && info?.parentID && config.auto_spawn) {
      if (!pendingSpawns.has(info.id) && !trackedPanes.has(info.id)) {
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

function normalizeName(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replaceAll("ё", "е")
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
      current = readPane(pane, 200)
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
        "Задать/изменить человекочитаемое имя (никнейм) агента/pane: например «огонёк», «зеленушка». После этого по имени работают tmux_agents_send/read/ask/close. Без target — текущая сессия.",
      input: {
        type: "object",
        properties: {
          name: { type: "string", description: "Имя агента, например Огонёк" },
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
        const saved = setName(pane.id, name)
        return {
          content: JSON.stringify({ named: true, pane: pane.id, name: saved }, null, 2),
        }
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
        const sid = paneToSessionID(pane)
        const timeout = Math.min(Math.max(Number(input?.timeout_ms) || 120000, 1000), 600000)
        const baseline = readPane(pane, 200)
        const started = Date.now()
        sendText(pane, input?.text)
        let replied = false
        if (sid) replied = await waitForSessionReply(sid, started, timeout)
        if (!replied && !sid) replied = await waitForScreenStable(pane, baseline, timeout)
        const out = readPane(pane, 200)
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
            out,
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

function startEvents(ctx, config) {
  if (eventsStarted) return null
  eventsStarted = true
  const controller = new AbortController()
  // Только типы, которые реально есть в OpenCodeEvent этого сервера
  // (иначе ctx.event.subscribe ругается "ignoring unknown event types").
  const types = [
    "session.created",
    "session.deleted",
    "session.idle",
    "session.status",
    "permission.asked",
    "permission.replied",
    "session.execution.failed",
    "form.created",
    "form.replied",
    "form.cancelled",
  ]
  ;(async () => {
    try {
      for await (const event of ctx.event.subscribe({ types, signal: controller.signal })) {
        try {
          await handleEvent(event, ctx, config)
        } catch (error) {
          console.error(`[tmux-agents] event ${event?.type} failed: ${error?.message || error}`)
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        console.error(`[tmux-agents] event subscription failed: ${error?.message || error}`)
      }
    }
  })()
  return () => controller.abort()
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
      return () => {
        if (stopEvents) stopEvents()
        eventsStarted = false
      }
    }
  },
}

// Для тестов/использования вне плагина
export { handleEvent, rememberSession, sessionInfo, trackedPanes }
