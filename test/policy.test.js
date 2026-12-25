import test from "node:test"
import assert from "node:assert/strict"
import { canDelegate, assertDelegateAllowed, policyLimits, normalizeName } from "../src/policy.js"

test("normalizeName игнорирует регистр и ё/е", () => {
  assert.equal(normalizeName(" Огонёк "), "огонек")
  assert.equal(normalizeName("ЗЕЛЕНУШКА"), "зеленушка")
})

test("allow_any=true разрешает любому любому", () => {
  assert.equal(canDelegate({ allow_any: true }, "a", "b"), true)
  assert.equal(canDelegate({}, "a", "b"), true)
})

test("allow_any=false учитывает allowed-пары (объекты и строки, *)", () => {
  const policy = {
    allow_any: false,
    allowed: [
      { from: "Огонёк", to: "Зеленушка" },
      "синеглазка->*",
    ],
  }
  assert.equal(canDelegate(policy, "огонек", "зеленушка"), true)
  assert.equal(canDelegate(policy, "Огонёк", "Синеглазка"), false)
  assert.equal(canDelegate(policy, "Синеглазка", "кто-угодно"), true)
})

test("assertDelegateAllowed проверяет политику, длину и лимиты", () => {
  const policy = {
    allow_any: true,
    max_pending_total: 2,
    max_pending_per_target: 1,
    max_task_chars: 10,
  }
  assert.throws(
    () => assertDelegateAllowed(policy, { from: "a", to: "b", text: "x".repeat(11), pendingTasks: [] }),
    /слишком длинный/,
  )
  assert.throws(
    () =>
      assertDelegateAllowed(policy, {
        from: "a",
        to: "b",
        text: "ok",
        pendingTasks: [{ to: "b" }],
      }),
    /лимит pending-задач для/,
  )
  assert.throws(
    () =>
      assertDelegateAllowed(policy, {
        from: "a",
        to: "b",
        text: "ok",
        pendingTasks: [{ to: "x" }, { to: "y" }],
      }),
    /лимит pending-задач исчерпан/,
  )
  assert.doesNotThrow(() =>
    assertDelegateAllowed(policy, { from: "a", to: "b", text: "ok", pendingTasks: [] }),
  )
})

test("policyLimits возвращает дефолты", () => {
  const limits = policyLimits({})
  assert.equal(limits.max_pending_total, 100)
  assert.equal(limits.max_pending_per_target, 10)
  assert.equal(limits.max_timeout_ms, 3600000)
  assert.equal(limits.max_task_chars, 20000)
})
