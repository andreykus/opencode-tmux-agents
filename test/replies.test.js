import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { listTasks, getTask } from "../src/tasks.js"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tmux-replies-"))
test.after(() => fs.rmSync(dir, { recursive: true, force: true }))
process.env.XDG_STATE_HOME = process.env.XDG_CONFIG_HOME = dir
delete process.env.TMUX
delete process.env.TMUX_PANE
process.env.TMUX_BIN = path.join(dir, "tmux")
fs.writeFileSync(process.env.TMUX_BIN, `#!/bin/sh
if [ "$1" = list-panes ]; then
  printf '%%1\\ts\\t1\\t@1\\topencode\\tOC | Work\\t/work\\tses_worker\\t\\tРосинка\\n'
fi
`, { mode: 0o700 })

async function client(synthetic, notify = true) {
  // Независимые экземпляры плагина с одним XDG_STATE_HOME.
  const { default: plugin } = await import(`../index.js?instance=${Math.random()}`)
  const tools = new Map()
  await plugin.setup({
    options: { indicate: false, auto_spawn: false, policy: { notify_on_reply: notify } },
    tool: { transform: (fn) => fn({ add: (tool) => tools.set(tool.name, tool) }) },
    session: { synthetic },
  })
  return async (name, args, sessionID = "ses_origin") =>
    JSON.parse((await tools.get(`tmux_agents_${name}`).execute(args, { sessionID })).content)
}

test("поздний reply возобновляет исходную сессию один раз, без привязки к панели", async () => {
  const messages = []
  const coordinator = await client()
  const worker = await client(async (m) => { messages.push(m); return m })
  const { task_id, timed_out } = await coordinator("delegate", { target: "%1", task: "long", timeout_ms: 1000 })
  assert.equal(timed_out, true)
  const input = { task_id, status: "done", result: "отчёт\n" + "x".repeat(350) + " конец" }
  await worker("reply", input, "ses_worker")
  await worker("reply", input, "ses_worker")
  assert.equal(messages.length, 1)
  assert.equal(messages[0].sessionID, "ses_origin")
  assert.equal(messages[0].resume, true)
  assert.ok(messages[0].text.includes(task_id))
  assert.match(messages[0].text, /пользовател/)
  assert.equal((await coordinator("tasks", { task_id })).result, input.result)
})

test("быстрый ответ из другого экземпляра приходит только через delegate", async () => {
  const messages = []
  const coordinator = await client()
  const worker = await client(async (m) => messages.push(m))
  const waiting = coordinator("delegate", { target: "%1", task: "fast", timeout_ms: 3000 })
  await new Promise((resolve) => setImmediate(resolve))
  const [task] = listTasks({ status: "pending" })
  await worker("reply", { task_id: task.id, result: "ok" }, "ses_worker")
  assert.equal((await waiting).result, "ok")
  assert.deepEqual(messages, [])
})

test("fanout: ошибка исполнителя будит координатора; отключение и недоступный API безопасны", async () => {
  const messages = []
  const worker = await client(async (m) => { messages.push(m); throw Error("offline") })
  const jobs = await Promise.all([true, false].map(async (notify) => {
    const coordinator = await client(undefined, notify)
    const out = await coordinator("fanout", { targets: ["%1"], task: "fanout", timeout_ms: 1000 })
    return out.results[0].task_id
  }))
  for (const task_id of jobs) {
    await worker("reply", { task_id, status: "failed", error: "blocked" }, "ses_worker")
    assert.equal(getTask(task_id).error, "blocked")
  }
  assert.equal(messages.length, 1)
  assert.ok(messages[0].text.includes(jobs[0]))
  assert.match(messages[0].text, /failed/)
})
