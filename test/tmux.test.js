import test from "node:test"
import assert from "node:assert/strict"
import { parsePanes, resolveTarget, isAgentPane } from "../src/tmux.js"
import { mergeConfig, DEFAULT_CONFIG } from "../src/config.js"

const sample = [
  "%5\tmain\t1.3\t@1\topencode\tOC | Общение\t/home/a/SDLC\tses_abc\tworking\tОгонёк\tcoordinator\tcoordination,planning",
  "%6\tmain\t1.2\t@1\topencode\tOC | Спека\t/home/a/bivcode\tses_def\tpermission\tЗеленушка\texecutor\tcoding,review",
  "%2\tmain\t1.1\t@1\tbash\takustov-nb\t/home/a\t\t\t\t\t",
].join("\n")

test("parsePanes разбирает поля pane", () => {
  const panes = parsePanes(sample)
  assert.equal(panes.length, 3)
  assert.equal(panes[0].id, "%5")
  assert.equal(panes[0].agentSession, "ses_abc")
  assert.equal(panes[0].state, "working")
  assert.equal(panes[0].name, "Огонёк")
  assert.equal(panes[0].role, "coordinator")
  assert.equal(panes[0].caps, "coordination,planning")
  assert.equal(panes[1].state, "permission")
  assert.equal(panes[1].role, "executor")
  assert.equal(panes[1].caps, "coding,review")
  assert.equal(panes[2].agentSession, "")
})

test("resolveTarget находит по id, имени, title, path, session", () => {
  const panes = parsePanes(sample)
  assert.equal(resolveTarget("%6", panes).id, "%6")
  assert.equal(resolveTarget("зеленушка", panes).id, "%6")
  assert.equal(resolveTarget("огонек", panes).id, "%5")
  assert.equal(resolveTarget("Спека", panes).id, "%6")
  assert.equal(resolveTarget("/home/a/SDLC", panes).id, "%5")
  assert.equal(resolveTarget("ses_def", panes).id, "%6")
  assert.throws(() => resolveTarget("OC |", panes), /неоднозначный/)
  assert.throws(() => resolveTarget("%99", panes), /не найден/)
})

test("isAgentPane отличает opencode от bash", () => {
  const panes = parsePanes(sample)
  assert.equal(isAgentPane(panes[0]), true)
  assert.equal(isAgentPane(panes[2]), false)
})

test("mergeConfig накладывает options и indication", () => {
  const cfg = mergeConfig(
    { layout: "tiled", indication: { permission: { style: "fg=yellow" } }, policy: { allow_any: false } },
    { auto_close: false, indication: { done: { style: "fg=red" } }, policy: { max_pending_total: 7 } },
  )
  assert.equal(cfg.layout, "tiled")
  assert.equal(cfg.auto_close, false)
  assert.equal(cfg.indication.permission.style, "fg=yellow")
  assert.equal(cfg.indication.done.style, "fg=red")
  assert.equal(cfg.indication.question.style, DEFAULT_CONFIG.indication.question.style)
  assert.equal(cfg.policy.allow_any, false)
  assert.equal(cfg.policy.max_pending_total, 7)
  assert.equal(cfg.policy.max_pending_per_target, DEFAULT_CONFIG.policy.max_pending_per_target)
})
