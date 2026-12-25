import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const DEFAULT_INDICATION = {
  working: { style: "default", label: "working" },
  permission: { style: "fg=colour179,bold", label: "permission" },
  question: { style: "fg=colour97,bold", label: "question" },
  done: { style: "fg=colour131,bold", label: "done" },
  error: { style: "fg=colour160,bold", label: "error" },
}

export const DEFAULT_CONFIG = {
  // Авто-панели для дочерних (subagent) сессий: list/send/read + viewer.
  auto_spawn: true,
  auto_close: true,
  layout: "main-vertical", // main-vertical | main-horizontal | tiled | even-horizontal | even-vertical | none
  main_pane_size: 60,
  split: "-h",
  spawn_command: "opencode --session {sessionID}",
  // Индикация состояния агента в tmux (pane style + @tmux_agents_state).
  indicate: true,
  indication: DEFAULT_INDICATION,
}

export function configPath(env = process.env) {
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config")
  return path.join(base, "opencode", "tmux-agents.json")
}

export function mergeConfig(fileConfig = {}, options = {}) {
  const merged = { ...DEFAULT_CONFIG, ...fileConfig, ...options }
  merged.indication = {
    ...DEFAULT_INDICATION,
    ...(fileConfig && fileConfig.indication ? fileConfig.indication : {}),
    ...(options && options.indication ? options.indication : {}),
  }
  return merged
}

export function loadConfig(options = {}, env = process.env) {
  let fileConfig = {}
  const p = configPath(env)
  try {
    if (fs.existsSync(p)) {
      fileConfig = JSON.parse(fs.readFileSync(p, "utf8"))
    }
  } catch (error) {
    console.error(`[tmux-agents] не удалось прочитать ${p}: ${error?.message || error}`)
  }
  return mergeConfig(fileConfig, options || {})
}
