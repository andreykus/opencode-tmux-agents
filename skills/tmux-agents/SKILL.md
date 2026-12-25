---
name: tmux-agents
description: Общение с другими OpenCode-агентами через tmux — найти pane, отправить задачу/вопрос, прочитать экран и ответ; открыть/закрыть viewer-pane; состояние агентов в tmux. Используй, когда просят передать сообщение другому агенту, спросить его, узнать, что он делает, или посмотреть за субагентом.
---

# Общение агентов через tmux

Плагин `opencode-tmux-agents` даёт инструменты:

- `tmux_agents_list` — список tmux-pane с OpenCode-агентами (`%id | команда | title [state] | каталог`),
  `all: true` — все pane. Внизу — tracked pane (viewer'ы).
- `tmux_agents_send` — отправить сообщение в pane (`target` — id `%6` или уникальная подстрока
  title/path, `text`). Многострочный текст отправляется через `paste-buffer`, короткий — `send-keys`.
- `tmux_agents_read` — прочитать экран pane (`target`, `lines` — сколько строк с конца, по умолчанию 80).
- `tmux_agents_spawn` — открыть tmux-pane с live-просмотром сессии OpenCode
  (`opencode --session <id>`); без `sessionID` — текущей сессии.
- `tmux_agents_close` — закрыть pane по `sessionID` (если tracked) или по id/title/path pane.

## Имена агентов

- У каждого агента может быть человекочитаемое имя (никнейм): «огонёк», «зеленушка» и т.п.
  Оно хранится в tmux pane option `@tmux_agents_name` и показывается в `tmux_agents_list`.
- Назначить/сменить имя: `tmux_agents_name({ name: "Огонёк" })` — текущей сессии;
  `tmux_agents_name({ name: "Зеленушка", target: "%6" })` — другому pane.
- Дальше `target` в `send/read/ask/close` можно указывать по имени: `target: "зеленушка"`
  (регистр и ё/е не важны). Если в окне один pane, окно tmux тоже переименовывается.
- `tmux_agents_ask({ target: "зеленушка", text: "..." })` — отправить поручение и дождаться
  ответа: ждёт `session.idle` целевой сессии (fallback — стабилизация экрана), возвращает экран с ответом.

## Сценарий «Огонёк → Зеленушка»

1. `tmux_agents_name({ name: "Огонёк", role: "coordinator" })` — назвать эту сессию (координатор).
2. `tmux_agents_list` → найти pane исполнителя;
   `tmux_agents_name({ target: "%6", name: "Зеленушка", role: "executor" })`.
3. В цикле поручений:
   - `tmux_agents_delegate({ target: "зеленушка", task: "<поручение>", title: "..." })` —
     создаёт `task_id`, шлёт задачу в pane и ждёт `tmux_agents_reply`; возвращает
     `{ task_id, status, result, replied, timed_out }`;
   - обработать `result`, обновить свой план/статус и выдать следующее поручение;
   - если поручение длинное и вернулся `timed_out: true` — проверить позже
     `tmux_agents_tasks({ status: "pending" })` или `tmux_agents_tasks()`;
   - быстрый вопрос по экрану — `tmux_agents_ask({ target: "зеленушка", text: "..." })`.
4. Состояние «зеленушки» видно в `tmux_agents_list` (`[working]`, `[permission]`, `[done]`, ...).

### Протокол задачи (обязателен для исполнителя)

Получив в tmux сообщение `[tmux-agents task <task_id>] от <имя>`:

1. Выполни поручение.
2. Вызови `tmux_agents_reply({ task_id: "<task_id>", status: "done" | "failed", result: "<итог>" })`.
   Результат сохраняется в файле задачи, координатор получит его из `delegate`.

## Порядок

1. `tmux_agents_list` — найди target. Если pane id неизвестен или их несколько — адресуй по
   подстроке title/path; при неоднозначности уточни.
2. `tmux_agents_read` — убедись, что агент на приглашении ввода, а не в диалоге/меню.
3. `tmux_agents_send` — передай вопрос или задачу.
4. `tmux_agents_read` (при необходимости несколько раз с паузой) — прочитай ответ.
   Пока агент занят, сообщение стоит в очереди; дождись, пока закончится текущая работа.
   Для ожидания можно использовать shell: `sleep 5` между чтениями.

## Авто-панели и индикация

- Для каждой дочерней (subagent) сессии плагин автоматически открывает tmux-pane с
  `opencode --session <child-id>` (live-вывод) и закрывает его на `session.idle` / `session.deleted`
  (настраивается `auto_spawn` / `auto_close` в `~/.config/opencode/tmux-agents.json`).
- Состояние агента пишется в pane option `@tmux_agents_state` и подсвечивает pane:
  `working`, `permission` (permission.asked), `question` (question.asked), `done` (session.idle),
  `error` (session.error). Цвета — в `indication` конфиге.
- В tmux можно показывать состояние в рамке/статусе, например:
  `set -g pane-border-status top`
  `set -g pane-border-format '#{?@tmux_agents_state,#{@tmux_agents_state} · ,}#{pane_title}'`

## Правила

- Не хардкодь `%N` навсегда: id меняется при пересоздании pane — ищи через list.
- Если агент уже занят, не дублируй сообщения — оно уже в очереди (проверь read).
- tmux-экран показывает только видимое/scrollback, без структурированных tool-call'ов.
  Если нужна полная история и обе TUI на одном сервисе OpenCode — дополнительно
  `opencode session export <session-id>` или `opencode api get /api/session`.
- Вручную те же действия:
  ```bash
  tmux list-panes -a -F '#{pane_id} #{pane_title} #{pane_current_path}'
  tmux send-keys -t %6 -l 'текст' && tmux send-keys -t %6 Enter
  tmux capture-pane -p -t %6 -S -80
  ```
