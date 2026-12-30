# opencode-tmux-agents

Проект из двух локальных плагинов для OpenCode V2:

- **корень репозитория** — `tmux-agents` (server-плагин): общение агентов через tmux, авто-панели субагентов и индикация состояния;
- **`token-speed/`** — TUI-плагин скорости токенов: спарклайн/панель `/tps` (в этом проекте `showFooter: false`, футер отключён).

## Плагин tmux-agents

Плагин для OpenCode V2: общение агентов через tmux, авто-панели для субагентов (в духе [opentmux](https://github.com/AnganSamadder/opentmux)) и индикация состояния в tmux (в духе [opencode-tmux-signal](https://github.com/Adamkadaban/opencode-tmux-signal)).

## Возможности

### 1. Общение агент ↔ агент через tmux
- `tmux_agents_list` — найти OpenCode-pane (`[имя/роль:caps] %id | команда | title [state] | каталог`)
- `tmux_agents_name` — имя, роль и capabilities агента («Огонёк», «Зеленушка»); без `target` — текущей сессии
- `tmux_agents_send` — отправить сообщение/задачу (`target` = имя, `%6` или подстрока title/path, `text`; многострочное через `paste-buffer`)
- `tmux_agents_read` — прочитать экран pane (`capture-pane` + scrollback)
- `tmux_agents_ask` — отправить поручение и дождаться ответа (ждёт `session.idle` целевой сессии, fallback — стабилизация экрана), вернуть экран с ответом
- `tmux_agents_delegate` / `tmux_agents_reply` / `tmux_agents_tasks` / `tmux_agents_fanout` / `tmux_agents_cancel` — структурированные задачи (см. ниже)
- `tmux_agents_roster` / `tmux_agents_policy` — реестр агентов, политика имён и делегирования
- `tmux_agents_discover` — регистрация безымянных панелей при старте, каждые `discover_interval_ms` и по запросу
- `tmux_agents_launch` — запустить нового агента (новое окно/pane, каталог, необязательное имя, роль, capabilities, `init_prompt`)
- `tmux_agents_init` — инициализировать существующий pane как агента (имя/роль/capabilities/`init_prompt`)

### Политика имён

`tmux_agents_launch({ role: "executor" })` выбирает первое свободное имя: Огонёк, Зеленушка, Синеглазка, Искорка, Росинка и далее. Используйте `name` из ответа. После однословных имён идут сочетания («Тихая Ива» и другие). При исчерпании списка нужно задать имя явно. Занятыми считаются имена открытых панелей и записи `~/.local/state/opencode/tmux-agents/registry.json`, включая отключённых агентов.

Для безымянной панели `init` и `discover` сначала ищут единственную сохранённую запись по каталогу и заголовку. Старые `Агент-N` не восстанавливаются. У работающих панелей сохраняются текущие имена. Явный `name` позволяет выбрать имя вручную.

Проверить режим можно в `tmux_agents_policy().naming` или `tmux_agents_roster().policy.naming`. По умолчанию действует `personal`. Для прежней нумерации установите `"auto_name_prefix": "Агент"` в `~/.config/opencode/tmux-agents.json` (режим `numbered`).

Имена хранятся в tmux pane option `@tmux_agents_name`; `target` в `send/read/ask/close` понимает имя без учёта регистра и ё/е. Если в окне один pane, окно tmux тоже переименовывается. Показать имена в рамке:

```tmux
set -g pane-border-status top
set -g pane-border-format '#{?@tmux_agents_name,#{@tmux_agents_name} · ,}#{pane_title}'
```

### Сценарий «координатор → исполнитель»

```
tmux_agents_name({ name: "Огонёк", role: "coordinator" })     # эта сессия — координатор
tmux_agents_name({ target: "%6", name: "Зеленушка", role: "executor" })
tmux_agents_delegate({ target: "зеленушка", task: "<поручение>", title: "..." })
tmux_agents_tasks()                                           # статусы задач
```

Протокол: `delegate` создаёт задачу, шлёт в tmux сообщение `[tmux-agents task <id>] ...` и ждёт
ответа; исполнитель после работы вызывает `tmux_agents_reply({ task_id, status: "done"|"failed", result })`.
Результат хранится в `~/.local/state/opencode/tmux-agents/tasks/<id>.json` (структурированно, без парсинга экрана).
`tmux_agents_ask` остаётся для быстрых вопросов по экрану.

Дальше «Огонёк» в цикле: даёт поручение → получает результат → обновляет свой процесс/план → даёт следующее поручение. Состояние исполнителя видно в `tmux_agents_list` (`[working]` / `[permission]` / `[done]` / ...).

### 2. Авто-панели субагентов (opentmux-стиль)
- на `session.created` с `parentID` открывается tmux-pane с `opencode --session <child-id>` (live-вывод)
- на `session.idle` / `session.deleted` pane закрывается (`auto_close`)
- раскладка настраивается (`layout`: `main-vertical`, `main-horizontal`, `tiled`, `even-horizontal`, `even-vertical`, `none`)
- `tmux_agents_spawn` — вручную открыть viewer-pane для любой сессии (по умолчанию текущей)
- `tmux_agents_close` — закрыть pane/viewer

### 3. Индикация состояния в tmux
Плагин слушает события OpenCode и пишет состояние в pane option `@tmux_agents_state`, а также подсвечивает pane через `select-pane -P`:

| состояние | событие | цвет по умолчанию |
|---|---|---|
| `working` | `session.status` busy / `permission.replied` / `question.replied` | default |
| `permission` | `permission.asked` / `permission.v2.asked` | жёлтый (`colour179`) |
| `question` | `question.asked` / `question.v2.asked` | фиолетовый (`colour97`) |
| `done` | `session.idle` | мягко-красный (`colour131`) |
| `error` | `session.error` | красный (`colour160`) |

Пример для tmux (`~/.tmux.conf`), чтобы видеть имя и состояние в рамке:

```tmux
set -g pane-border-status top
set -g pane-border-format '#{?@tmux_agents_name,#{@tmux_agents_name} · ,}#{?@tmux_agents_state,[#{@tmux_agents_state}] · ,}#{pane_title}'
```

Окно в status bar: агрегированное состояние пишется в window option `@tmux_agents_window_state`
(приоритет: `permission > question > error > done > working`), окно красится через
`window-status-style`, а при переходе в окно подсветка сбрасывается хуком:

```tmux
set -g window-status-format '#{?@tmux_agents_window_state,[#{@tmux_agents_window_state}] ,}#[fg=#4C566A] #I:#W '
set -g window-status-current-format '#{?@tmux_agents_window_state,[#{@tmux_agents_window_state}] ,}#[fg=#88C0D0,bold] #I:#W '
set-hook -g after-select-window 'set-window-option window-status-style default'
```

Важно: внутри ветвей `#{?...}` нельзя использовать запятые (например, `#[fg=...,bold]`) — tmux 3.4 обрезает формат; стиль задавайте через `select-pane -P` / `window-status-style`.

## Установка

Локальный путь (как сейчас в конфиге):

```jsonc
{
  "plugins": [
    "/home/akustov/IdeaProjects/opencode-tmux-agents"
  ]
}
```

Опционально в `~/.config/opencode/opencode.json`:

```jsonc
{
  "plugins": [
    {
      "package": "/home/akustov/IdeaProjects/opencode-tmux-agents",
      "options": {
        "auto_spawn": true,
        "auto_close": true,
        "layout": "main-vertical",
        "indicate": true
      }
    }
  ]
}
```

Или как npm-пакет (после публикации): `opencode plugin add opencode-tmux-agents`.

## Политики, лимиты, восстановление

Секция `policy` в `~/.config/opencode/tmux-agents.json`:

```json
"policy": {
  "allow_any": true,
  "allowed": [{ "from": "Огонёк", "to": "Зеленушка" }],
  "max_pending_total": 100,
  "max_pending_per_target": 10,
  "max_timeout_ms": 3600000,
  "max_task_chars": 20000,
  "notify_on_reply": true
}
```

- `allow_any: false` — делегировать можно только по парам `allowed` (объекты `{from,to}` или строки `"огонёк->зеленушка"`, `"*"` — любой).
- Лимиты проверяются перед созданием задачи; при превышении `delegate/fanout` возвращают ошибку.
- `tmux_agents_policy({ target })` — посмотреть политику и можно ли делегировать.
- `tmux_agents_roster` — JSON-реестр агентов (имя, роль, capabilities, состояние) + сводка задач.
- `tmux_agents_fanout` — одно поручение нескольким исполнителям (`targets` или `capability`).
- `tmux_agents_cancel` — отменить pending-задачу.
- `recover_pending: true` — при старте плагина pending-задачи напоминаются исполнителям (сообщение `[tmux-agents recovery]`).
- `notify_on_reply: true` — после таймаута `delegate` или `fanout` ответ `done`/`failed` возобновляет исходную сессию OpenCode через `session.synthetic` с идентификатором поручения. Координатор читает `tmux_agents_tasks({task_id})` без обрезки результата и сообщает итог пользователю. Ответ в срок возвращается только синхронно. Для старых записей без ID сессии и при недоступности API остаётся уведомление tmux. Автоматическая доставка требует общего сервера OpenCode. С `false` результат доступен по ID без пробуждения.

## Конфиг

Файл `~/.config/opencode/tmux-agents.json` (пример — `tmux-agents.example.json`):

```json
{
  "auto_spawn": true,
  "auto_close": true,
  "layout": "main-vertical",
  "main_pane_size": 60,
  "split": "-h",
  "spawn_command": "opencode --session {sessionID}",
  "indicate": true,
  "indication": {
    "working": { "style": "default", "label": "working" },
    "permission": { "style": "fg=colour179,bold", "label": "permission" },
    "question": { "style": "fg=colour97,bold", "label": "question" },
    "done": { "style": "fg=colour131,bold", "label": "done" },
    "error": { "style": "fg=colour160,bold", "label": "error" }
  }
}
```

Опции из `opencode.json` (`options`) имеют приоритет над файлом.

## Скилл

Плагин регистрирует скилл `tmux-agents` (`skills/tmux-agents/SKILL.md`) — агент знает, как пользоваться инструментами.

## Ограничения

- Нужен tmux и `opencode` в `PATH`; viewer-панели работают только внутри tmux-сессии.
- Авто-панели создаются для дочерних сессий (`parentID`), а не для top-level TUI.
- Индикация `done` сбрасывается на следующем `busy`/`working`; «отметка о прочтении по фокусу» пока не реализована (опционально — tmux hooks).
- `opencode --session <id>` открывает TUI на существующей сессии через общий сервис OpenCode V2.

## Тесты

```bash
npm test
```
