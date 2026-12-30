import { normalizeName } from "./policy.js"

const names = [
  "Огонёк", "Зеленушка", "Синеглазка", "Искорка", "Росинка", "Светлячок",
  "Зорька", "Ручеёк", "Ласточка", "Лучик", "Звёздочка", "Ветерок",
  "Снежинка", "Василёк", "Малиновка", "Лисичка", "Колокольчик", "Капелька",
  "Пёрышко", "Синичка", "Одуванчик", "Ромашка", "Облачко", "Звонок",
]
const adjectives = [
  "Тихая", "Ясная", "Золотая", "Лунная", "Медовая", "Серебряная", "Светлая",
  "Синяя", "Ранняя", "Быстрая", "Весенняя", "Лесная", "Утренняя", "Звонкая",
  "Звёздная", "Снежная", "Морская", "Вечерняя", "Июньская", "Радужная",
]
const nouns = [
  "Ива", "Лилия", "Рябина", "Заря", "Искра", "Волна", "Сова", "Капля",
  "Берёзка", "Звезда", "Птица", "Сосна", "Речка", "Поляна", "Клюква",
  "Стрекоза", "Роза", "Песенка", "Вишня", "Ласточка",
]

export function namingPolicy(config) {
  const prefix = String(config?.auto_name_prefix ?? "").trim()
  return prefix
    ? { mode: "numbered", prefix }
    : { mode: "personal", examples: names.slice(0, 5), fallback: `${adjectives[0]} ${nouns[0]}` }
}

// Живое имя нельзя восстановить на второй панели. Сохранённое — нельзя
// выдавать заново, пока агент отключён.
export function namePool(panes, registry, config) {
  const active = new Set(panes.map((p) => normalizeName(p.name)).filter(Boolean))
  const reserved = new Set(registry.map((a) => normalizeName(a.name)))
  const free = (name) => !active.has(normalizeName(name)) && !reserved.has(normalizeName(name))
  const { prefix } = namingPolicy(config)
  function next() {
    if (prefix) {
      let n = 1
      while (!free(`${prefix}-${n}`)) n++
      return `${prefix}-${n}`
    }
    for (const name of names) if (free(name)) return name
    for (const adjective of adjectives) {
      for (const noun of nouns) {
        const name = `${adjective} ${noun}`
        if (free(name)) return name
      }
    }
    throw new Error("Свободные имена закончились. Укажите уникальное имя явно через name.")
  }
  return { active, next }
}
