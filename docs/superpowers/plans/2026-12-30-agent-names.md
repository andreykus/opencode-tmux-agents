# Agent names Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Новые агенты получают свободные имена, существующие сохраняют адреса.

**Architecture:** Один выбор имени в `src/naming.js` для `discover`, `init` и `launch` в `index.js`. `src/registry.js` отличает восстановление от новой выдачи; `policy` и `roster` показывают действующее правило.

**Tech Stack:** Node.js, node:test, tmux, OpenCode V2.

---

- [x] `test/naming.test.js`: на изолированном сервере tmux воспроизведена ошибка восстановления. До исправления `node --test test/naming.test.js` показал `Агент-5` вместо `Росинка` и `Агент-7` вместо `Синеглазка`.
- [x] `src/config.js`, `src/naming.js`, `src/registry.js`: убран префикс по умолчанию. Для выбора свободного имени применяется `normalizeName`, при восстановлении пропускаются старые номера и неоднозначные совпадения.
- [x] `index.js`, `src/tmux.js`: имя выбирается до создания окна, возвращается вызывающему агенту и сразу сохраняется. Проверка `assert.ok(!tools.get("tmux_agents_launch").input.required?.includes("name"))`.
- [x] `skills/tmux-agents/SKILL.md`, `tmux-agents.example.json`, `README.md`: описан `tmux_agents_launch({ role: "executor" })` без ручного выбора имени. Интеграционный тест проверяет зарегистрированный скилл и `tmux_agents_policy`.
- [x] `npm test`, `git diff --check`, `tmux list-panes -a -F '#{pane_id} #{@tmux_agents_name}'`: 18 тестов проходят, Росинка на своей панели, остальные имена прежние.
