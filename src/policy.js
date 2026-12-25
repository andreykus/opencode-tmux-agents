/**
 * Политики делегирования между агентами.
 */

export function normalizeName(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replaceAll("ё", "е")
}

function matchRule(rule, from, to) {
  let f
  let t
  if (typeof rule === "string") {
    const parts = rule.split(/->|→/)
    f = parts[0]
    t = parts[1]
  } else if (rule && typeof rule === "object") {
    f = rule.from
    t = rule.to
  }
  if (f === undefined || t === undefined) return false
  const nf = normalizeName(f)
  const nt = normalizeName(t)
  const mf = nf === "*" || nf === normalizeName(from)
  const mt = nt === "*" || nt === normalizeName(to)
  return mf && mt
}

export function canDelegate(policy, from, to) {
  if (!policy) return true
  if (policy.allow_any !== false) return true
  const allowed = Array.isArray(policy.allowed) ? policy.allowed : []
  return allowed.some((rule) => matchRule(rule, from, to))
}

export function policyLimits(policy = {}) {
  return {
    max_pending_total: Number(policy.max_pending_total) > 0 ? Number(policy.max_pending_total) : 100,
    max_pending_per_target:
      Number(policy.max_pending_per_target) > 0 ? Number(policy.max_pending_per_target) : 10,
    max_timeout_ms: Number(policy.max_timeout_ms) > 0 ? Number(policy.max_timeout_ms) : 3_600_000,
    max_task_chars: Number(policy.max_task_chars) > 0 ? Number(policy.max_task_chars) : 20_000,
  }
}

/**
 * Проверяет политику и лимиты перед созданием задачи. Бросает Error с причиной.
 */
export function assertDelegateAllowed(policy, { from, to, text, pendingTasks }) {
  if (!canDelegate(policy, from, to)) {
    throw new Error(`политика: агент «${from}» не может делегировать агенту «${to}»`)
  }
  const limits = policyLimits(policy)
  const len = String(text ?? "").length
  if (len > limits.max_task_chars) {
    throw new Error(`текст задачи слишком длинный (${len} > ${limits.max_task_chars})`)
  }
  const pending = Array.isArray(pendingTasks) ? pendingTasks : []
  if (pending.length >= limits.max_pending_total) {
    throw new Error(`лимит pending-задач исчерпан (${pending.length} >= ${limits.max_pending_total})`)
  }
  const perTarget = pending.filter((t) => normalizeName(t.to) === normalizeName(to)).length
  if (perTarget >= limits.max_pending_per_target) {
    throw new Error(
      `лимит pending-задач для «${to}» исчерпан (${perTarget} >= ${limits.max_pending_per_target})`,
    )
  }
}
