import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { upsertAgent, findRegisteredAgent, listRegistry } from "../src/registry.js"
import { namePool } from "../src/naming.js"
import { normalizeName } from "../src/policy.js"

// Only the private socket is reachable, even when npm test runs inside tmux.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tmux-names-"))
process.env.XDG_STATE_HOME = process.env.XDG_CONFIG_HOME = dir
delete process.env.TMUX
delete process.env.TMUX_PANE
process.env.TMUX_BIN = path.join(dir, "test-tmux")
fs.writeFileSync(process.env.TMUX_BIN, '#!/bin/sh\nexec tmux -S "$XDG_STATE_HOME/socket" "$@"\n', { mode: 0o700 })
const { default: plugin } = await import("../index.js")
const tools = new Map()
let skill
await plugin.setup({
  options: { indicate: false, auto_spawn: false },
  tool: { transform: (fn) => fn({ add: (tool) => tools.set(tool.name, tool) }) },
  skill: { transform: (fn) => fn({ add: (s) => { skill = s } }) },
})
const call = async (name, args = {}) =>
  JSON.parse((await tools.get(`tmux_agents_${name}`).execute(args, {})).content)
const tmux = (...args) => execFileSync(process.env.TMUX_BIN, args, { encoding: "utf8" }).trim()
test.after(() => {
  if (fs.existsSync(path.join(dir, "socket"))) tmux("kill-server")
  fs.rmSync(dir, { recursive: true, force: true })
})

test("агент видит автоматический выбор в API, политике и скилле", async () => {
  assert.ok(!tools.get("tmux_agents_launch").input.required?.includes("name"))
  assert.match(skill.content, /tmux_agents_launch\(\{\s*role:/)
  assert.equal((await call("policy")).naming.mode, "personal")
})

test("после однословных имён идут сочетания, при исчерпании дублей нет", () => {
  const pool = namePool([], [])
  const issued = []
  assert.throws(() => {
    for (let i = 0; i < 1000; i++) {
      const name = pool.next()
      issued.push(name)
      pool.active.add(normalizeName(name))
    }
  }, /Свободные имена закончились/)
  assert.equal(issued.find((name) => name.includes(" ")), "Тихая Ива")
  assert.equal(pool.active.size, issued.length)
  assert.equal(namePool([{ name: "бот-1" }], [], { auto_name_prefix: "Бот" }).next(), "Бот-2")
})

test("восстановление пропускает номер, но не угадывает при двух личных именах", () => {
  const env = { XDG_STATE_HOME: path.join(dir, "restore") }
  const key = { directory: "/example", title: "OC | Проверка" }
  upsertAgent({ ...key, name: "Агент-5" }, env)
  upsertAgent({ ...key, name: "Росинка" }, env)
  assert.equal(findRegisteredAgent(key, env)?.name, "Росинка")
  assert.equal(findRegisteredAgent({ ...key, title: "OC | Новый" }, env), null)
  upsertAgent({ ...key, name: "Искорка" }, env)
  assert.equal(findRegisteredAgent(key, env), null)
})

test("обнаружение, запуск и init используют общие имена в изолированном tmux", (t) => {
  if (spawnSync("tmux", ["-V"]).error) return t.skip("tmux не установлен")
  return exerciseTmux()
})

async function exerciseTmux() {
  const first = tmux("-f", "/dev/null", "new-session", "-dP", "-F", "#{pane_id}", "-c", dir, "sleep 60")
  const create = (title) => {
    const id = tmux("new-window", "-dP", "-F", "#{pane_id}", "-c", dir, "sleep 60")
    tmux("select-pane", "-t", id, "-T", `OC | ${title}`)
    return id
  }
  tmux("select-pane", "-t", first, "-T", "OC | Существующий")
  tmux("set-option", "-p", "-t", first, "@tmux_agents_name", "Агент-1")
  upsertAgent({ name: "ОГОНЕК", directory: "/offline" })
  upsertAgent({ name: "Искорка", directory: "/offline" })
  upsertAgent({ name: "Росинка", directory: "/offline" })
  upsertAgent({ name: "Агент-7", directory: dir, title: "OC | Старый" })
  upsertAgent({ name: "Синеглазка", role: "executor", directory: dir, title: "OC | Старый" })
  const old = create("Старый")
  const fresh = create("Новый")
  const second = create("Ещё один")
  const result = await call("discover")
  const byId = (id) => result.agents.find((p) => p.pane === id)
  assert.equal(byId(first).name, "Агент-1")
  assert.equal(byId(old).name, "Синеглазка")
  assert.equal(byId(old).role, "executor")
  assert.equal(byId(fresh).name, "Зеленушка")
  assert.notEqual(byId(second).name, byId(fresh).name)
  assert.deepEqual((await call("discover")).added, [])
  const launched = await call("launch", { command: "sleep 60", directory: dir })
  assert.ok(listRegistry().some((a) => a.name === launched.name))
  await assert.rejects(call("launch", { command: "sleep 60", name: "синеглазка" }), /занято/)
  const initialized = await call("init", { target: create("Без имени") })
  assert.ok(listRegistry().some((a) => a.name === initialized.name))
  await assert.rejects(call("name", { target: first, name: launched.name }), /занято/)
  assert.equal((await call("init", { target: launched.pane })).name, launched.name)
  const names = [byId(fresh).name, byId(second).name, launched.name, initialized.name]
  assert.equal(new Set(names).size, names.length)
  for (const name of names) assert.doesNotMatch(name, /^(Агент|Огонёк|Синеглазка|Росинка|Искорка)/)
  assert.equal((await call("launch", { command: "sleep 60", name: "Маяк" })).name, "Маяк")
  assert.deepEqual((await call("roster")).policy.naming, (await call("policy")).naming)
}
