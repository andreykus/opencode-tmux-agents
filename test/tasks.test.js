import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createTask, getTask, updateTask, listTasks, resolveTaskId, waitTask } from "../src/tasks.js"

async function withTempState(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tmux-agents-test-"))
  const prev = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = dir
  try {
    return await fn(dir)
  } finally {
    if (prev === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = prev
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test("createTask/updateTask/getTask сохраняют задачу и ответ", async () => {
  await withTempState(async () => {
    const task = createTask({ from: "Огонёк", to: "Зеленушка", text: "проверь движок", title: "движок" })
    assert.match(task.id, /^task_/)
    assert.equal(task.status, "pending")
    assert.equal(getTask(task.id).to, "Зеленушка")

    const done = updateTask(task.id, { status: "done", result: "ок, всё зелёное" })
    assert.equal(done.status, "done")
    assert.equal(getTask(task.id).result, "ок, всё зелёное")
  })
})

test("resolveTaskId понимает полный id и уникальный префикс", async () => {
  await withTempState(async () => {
    const task = createTask({ from: "a", to: "b", text: "x" })
    assert.equal(resolveTaskId(task.id), task.id)
    assert.equal(resolveTaskId(task.id.slice(0, 10)), task.id)
    assert.equal(resolveTaskId("task_nope"), null)
  })
})

test("listTasks фильтрует по статусу и сортирует по времени", async () => {
  await withTempState(async () => {
    const t1 = createTask({ from: "a", to: "b", text: "one" })
    await new Promise((resolve) => setTimeout(resolve, 2))
    const t2 = createTask({ from: "a", to: "b", text: "two" })
    updateTask(t2.id, { status: "done", result: "ok" })
    const all = listTasks()
    assert.equal(all.length, 2)
    assert.equal(all[0].id, t2.id)
    const pending = listTasks({ status: "pending" })
    assert.deepEqual(pending.map((t) => t.id), [t1.id])
  })
})

test("waitTask ждёт ответа и возвращает задачу", async () => {
  await withTempState(async () => {
    const task = createTask({ from: "a", to: "b", text: "x" })
    setTimeout(() => updateTask(task.id, { status: "done", result: "готово" }), 150)
    const { task: done, timedOut } = await waitTask(task.id, { timeoutMs: 2000, pollMs: 50 })
    assert.equal(timedOut, false)
    assert.equal(done.status, "done")
    assert.equal(done.result, "готово")
  })
})

test("waitTask возвращает timedOut, если ответа нет", async () => {
  await withTempState(async () => {
    const task = createTask({ from: "a", to: "b", text: "x" })
    const { task: still, timedOut } = await waitTask(task.id, { timeoutMs: 120, pollMs: 30 })
    assert.equal(timedOut, true)
    assert.equal(still.status, "pending")
  })
})
