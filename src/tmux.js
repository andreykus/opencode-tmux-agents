/**
 * Низкоуровневые операции с tmux: список pane, чтение/отправка сообщений,
 * спавн/закрытие viewer-pane, индикация состояния.
 */

import { execFileSync } from "node:child_process"

const TMUX = process.env.TMUX_BIN || "tmux"
const BUS_BUFFER = "opencode-agent-bus"

export const PANE_FORMAT = [
  "#{pane_id}",
  "#{session_name}",
  "#{window_index}.#{pane_index}",
  "#{window_id}",
  "#{pane_current_command}",
  "#{pane_title}",
  "#{pane_current_path}",
  "#{@tmux_agents_session}",
  "#{@tmux_agents_state}",
  "#{@tmux_agents_name}",
  "#{@tmux_agents_role}",
  "#{@tmux_agents_caps}",
].join("\t")

const PANE_FIELDS = [
  "id",
  "session",
  "window",
  "windowId",
  "command",
  "title",
  "path",
  "agentSession",
  "state",
  "name",
  "role",
  "caps",
]

export function tmux(args, input) {
  try {
    return execFileSync(TMUX, args, {
      encoding: "utf8",
      input,
      timeout: 10_000,
      stdio: ["pipe", "pipe", "pipe"],
    })
  } catch (error) {
    const stderr = error?.stderr ? String(error.stderr).trim() : ""
    const stdout = error?.stdout ? String(error.stdout).trim() : ""
    throw new Error(stderr || stdout || error?.message || "tmux failed")
  }
}

export function parsePanes(output) {
  return String(output || "")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const parts = line.split("\t")
      const pane = {}
      PANE_FIELDS.forEach((field, index) => {
        pane[field] = parts[index] ?? ""
      })
      return pane
    })
}

export function listPanes() {
  const out = tmux(["list-panes", "-a", "-F", PANE_FORMAT])
  return parsePanes(out)
}

export function isAgentPane(pane) {
  return (
    String(pane?.command || "").includes("opencode") ||
    String(pane?.title || "").toUpperCase().startsWith("OC")
  )
}

function normalizeName(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replaceAll("ё", "е")
}

export function resolveTarget(target, panes = listPanes()) {
  const raw = String(target ?? "").trim()
  if (!raw) throw new Error("target обязателен: имя, id pane (%6) или подстрока title/path")
  if (raw.startsWith("%")) {
    const exact = panes.find((p) => p.id === raw)
    if (!exact) throw new Error(`pane ${raw} не найден`)
    return exact
  }
  const needle = normalizeName(raw)
  const byName = panes.filter((p) => normalizeName(p.name) === needle)
  if (byName.length === 1) return byName[0]
  if (byName.length > 1) {
    throw new Error(
      `несколько pane с именем "${raw}": ` +
        byName.map((p) => `${p.id} (${p.title || p.path})`).join(", "),
    )
  }
  const matches = panes.filter(
    (p) =>
      normalizeName(p.id) === needle ||
      normalizeName(p.title).includes(needle) ||
      normalizeName(p.path).includes(needle) ||
      normalizeName(p.agentSession) === needle,
  )
  if (!matches.length) throw new Error(`нет pane подходящего под "${raw}"`)
  if (matches.length > 1) {
    throw new Error(
      `неоднозначный target "${raw}": ` +
        matches.map((p) => `${p.id} (${p.title || p.path})`).join(", "),
    )
  }
  return matches[0]
}

export function formatPane(pane) {
  const caps = pane.caps ? `:${pane.caps}` : ""
  const nick = pane.name ? `[${pane.name}${pane.role ? `/${pane.role}` : ""}${caps}] ` : ""
  const state = pane.state ? ` [${pane.state}]` : ""
  return `${nick}${pane.id} | ${pane.command} | ${pane.title || ""}${state} | ${pane.path || ""}`
}

export function sendText(pane, text) {
  if (!pane?.id) throw new Error("pane обязателен")
  if (!String(text ?? "").trim()) throw new Error("text пустой")
  const value = String(text)
  // Многострочный текст — через bracketed paste, чтобы \n не отправлял раньше времени.
  if (value.includes("\n")) {
    tmux(["load-buffer", "-b", BUS_BUFFER, "-"], value)
    tmux(["paste-buffer", "-b", BUS_BUFFER, "-t", pane.id])
    tmux(["delete-buffer", "-b", BUS_BUFFER])
  } else {
    tmux(["send-keys", "-t", pane.id, "-l", value])
  }
  tmux(["send-keys", "-t", pane.id, "Enter"])
}

export function readPane(pane, lines = 80) {
  let count = Number(lines)
  if (!Number.isFinite(count) || count < 1) count = 80
  count = Math.min(Math.floor(count), 2000)
  return tmux(["capture-pane", "-p", "-t", pane.id, "-S", `-${count}`])
}

/** Только видимый экран pane (без scrollback-истории). */
export function readVisiblePane(pane) {
  return tmux(["capture-pane", "-p", "-t", pane.id])
}

export function closePane(paneId) {
  try {
    tmux(["kill-pane", "-t", paneId])
    return true
  } catch {
    return false
  }
}

function applyLayout(paneId, config) {
  const layout = config?.layout
  if (!layout || layout === "none") return
  const windowId = tmux(["display-message", "-p", "-t", paneId, "#{window_id}"]).trim()
  if (!windowId) return
  try {
    const mainSize = Number(config.main_pane_size)
    if ((layout === "main-vertical" || layout === "main-horizontal") && Number.isFinite(mainSize)) {
      const option = layout === "main-vertical" ? "main-pane-width" : "main-pane-height"
      tmux(["set-window-option", "-t", windowId, option, `${mainSize}%`])
    }
    tmux(["select-layout", "-t", windowId, layout])
  } catch (error) {
    console.error(`[tmux-agents] layout ${layout} failed: ${error?.message || error}`)
  }
}

/**
 * Открывает tmux-pane с TUI, смотрящим в сессию OpenCode (live-стрим).
 * Возвращает { paneId, existing }.
 */
export function spawnViewPane({ sessionID, title, config, targetPane }) {
  const id = String(sessionID || "").trim()
  if (!id) throw new Error("sessionID обязателен")

  let panes = []
  try {
    panes = listPanes()
  } catch {
    panes = []
  }
  const existing = panes.find((p) => p.agentSession === id)
  if (existing) return { paneId: existing.id, existing: true }

  const command = String(config?.spawn_command || "opencode --session {sessionID}").replaceAll(
    "{sessionID}",
    id,
  )
  const args = ["split-window", "-d", "-P", "-F", "#{pane_id}"]
  if (config?.split) args.push(String(config.split))
  const target = targetPane || process.env.TMUX_PANE
  if (target) args.push("-t", target)
  args.push(command)

  const paneId = tmux(args).trim()
  if (!paneId) throw new Error("tmux split-window не вернул pane_id")

  tmux(["set-option", "-p", "-t", paneId, "@tmux_agents_session", id])
  if (title) tmux(["set-option", "-p", "-t", paneId, "@tmux_agents_title", String(title)])
  tmux(["select-pane", "-t", paneId, "-T", String(title || `agent:${id.slice(0, 12)}`).slice(0, 40)])

  applyLayout(paneId, config)
  return { paneId, existing: false }
}

/** Запустить новый OpenCode-агент в tmux (новое окно или pane) с именем/ролью/capabilities. */
export function launchAgentWindow({
  name,
  role,
  capabilities,
  directory,
  command,
  targetSession,
  targetPane,
  mode = "window",
}) {
  const cmd = String(command || "opencode")
  const isPane = mode === "pane"
  const args = isPane
    ? ["split-window", "-d", "-P", "-F", "#{pane_id}"]
    : ["new-window", "-d", "-P", "-F", "#{pane_id}"]
  if (isPane) {
    const target = targetPane || process.env.TMUX_PANE
    if (target) args.push("-t", target)
  } else {
    if (targetSession) args.push("-t", targetSession)
    if (name) args.push("-n", String(name))
  }
  if (directory) args.push("-c", String(directory))
  args.push(cmd)
  const paneId = tmux(args).trim()
  if (!paneId) throw new Error("tmux не вернул pane_id")
  const finalName = String(name || "Агент").trim()
  setName(paneId, finalName, role ?? "agent", capabilities)
  return { paneId, name: finalName }
}

export function setIndication(paneId, state, config) {
  if (!paneId || !state) return
  const indicator = config?.indication?.[state]
  const style = indicator?.style || "default"
  try {
    tmux(["set-option", "-p", "-t", paneId, "@tmux_agents_state", String(state)])
    tmux(["select-pane", "-t", paneId, "-P", style])
    const windowId = tmux(["display-message", "-p", "-t", paneId, "#{window_id}"]).trim()
    if (windowId) refreshWindowState(windowId, config)
  } catch (error) {
    console.error(`[tmux-agents] indication failed for ${paneId}: ${error?.message || error}`)
  }
}

const STATE_PRIORITY = ["permission", "question", "error", "done", "working"]

/**
 * Агрегирует состояние всех pane в окне и красит окно в status bar tmux
 * (window-status-style) + пишет @tmux_agents_state на окно.
 */
export function refreshWindowState(windowId, config) {
  if (!windowId) return
  try {
    // Только opencode-панели: у bash-pane нет своего @tmux_agents_state,
    // и tmux может отдавать window-fallback (иначе агрегат «залипает»).
    const panes = listPanes().filter((p) => p.windowId === windowId && isAgentPane(p))
    const states = panes.map((p) => p.state).filter(Boolean)
    const aggregate = STATE_PRIORITY.find((s) => states.includes(s)) || ""
    if (aggregate) {
      const style = config?.indication?.[aggregate]?.style || "default"
      tmux(["set-option", "-w", "-t", windowId, "@tmux_agents_window_state", aggregate])
      tmux(["set-window-option", "-t", windowId, "window-status-style", style])
    } else {
      tmux(["set-option", "-w", "-u", "-t", windowId, "@tmux_agents_window_state"])
      tmux(["set-window-option", "-t", windowId, "window-status-style", "default"])
    }
  } catch (error) {
    console.error(`[tmux-agents] window indication failed for ${windowId}: ${error?.message || error}`)
  }
}

/**
 * Задать человекочитаемое имя агента (никнейм) на pane.
 * Хранится в pane option @tmux_agents_name; если в окне один pane — переименовывает и окно.
 */
export function setName(paneId, name, role, capabilities) {
  const value = String(name ?? "").trim()
  if (!value) throw new Error("name пустой")
  tmux(["set-option", "-p", "-t", paneId, "@tmux_agents_name", value])
  if (role !== undefined) {
    tmux(["set-option", "-p", "-t", paneId, "@tmux_agents_role", String(role ?? "").trim()])
  }
  if (capabilities !== undefined) {
    const list = Array.isArray(capabilities)
      ? capabilities
      : String(capabilities ?? "")
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean)
    tmux(["set-option", "-p", "-t", paneId, "@tmux_agents_caps", list.join(",")])
  }
  try {
    const windowId = tmux(["display-message", "-p", "-t", paneId, "#{window_id}"]).trim()
    const sameWindow = listPanes().filter((p) => p.windowId === windowId)
    if (windowId && sameWindow.length === 1) {
      tmux(["rename-window", "-t", windowId, value])
    }
  } catch {
    // переименование окна — необязательное
  }
  return value
}

/** Мягкое уведомление в pane (tmux status message + option), не вставляя текст в промпт. */
export function notifyPane(paneId, message) {
  if (!paneId) return false
  const text = String(message ?? "").slice(0, 300)
  try {
    tmux(["set-option", "-p", "-t", paneId, "@tmux_agents_notice", text])
    tmux(["display-message", "-d", "5000", "-t", paneId, text])
    return true
  } catch {
    return false
  }
}
