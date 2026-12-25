import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { For, Show, createSignal } from "solid-js"
import { brailleChart, clamp, fmt, sparkline } from "./chart.ts"

/**
 * token-speed — live tokens/second graph for the OpenCode TUI.
 *
 * Speed is estimated from the character stream (text / reasoning / tool-input
 * deltas) and calibrated against the real token usage the server reports when
 * a step ends. History is kept per session in memory.
 */

type Options = {
  tickMs?: number
  historySeconds?: number
  chartHeight?: number
  compactWidth?: number
  tokensPerChar?: number
  includeReasoning?: boolean
  includeToolInput?: boolean
  showFooter?: boolean
  showSidebar?: boolean
}

type Settings = {
  tickMs: number
  historySeconds: number
  chartHeight: number
  compactWidth: number
  tokensPerChar: number
  includeReasoning: boolean
  includeToolInput: boolean
  showFooter: boolean
  showSidebar: boolean
}

type Stats = {
  samples: number[]
  chars: number
  stepChars: number
  tokensPerChar: number
  rate: number
  peak: number
  totalTokens: number
  steps: number
  stepStart: number
  stepDuration: number
  lastSpeed: number
  ttft: number
  lastDelta: number
  lastTick: number
}

type Totals = {
  tokens: number
  steps: number
  last: number
  ttft: number
  duration: number
}

type Api = {
  settings: Settings
  rate: (sessionID: string) => number
  samples: (sessionID: string) => number[]
  peak: (sessionID: string) => number
  totals: (sessionID: string) => Totals
  title: (sessionID: string) => string
  reset: (sessionID: string) => void
}

function FooterSpeed(props: { api: Api; sessionID?: string }) {
  const context = usePlugin()
  const id = () => props.sessionID ?? ""
  const rate = () => props.api.rate(id())
  const peak = () => {
    const values = props.api.samples(id()).slice(-props.api.settings.compactWidth)
    return Math.max(10, ...values, 0) * 1.1
  }

  return (
    <Show when={props.sessionID}>
      <text fg={rate() > 0 ? context.theme.text.action.primary.base : context.theme.text.faint}>
        {sparkline(props.api.samples(id()), props.api.settings.compactWidth, peak())} {fmt(rate())} t/s
      </text>
    </Show>
  )
}

function SidebarSpeed(props: { api: Api; sessionID: string }) {
  const context = usePlugin()
  const rate = () => props.api.rate(props.sessionID)
  const peak = () => Math.max(10, ...props.api.samples(props.sessionID).slice(-28), 0) * 1.1
  const totals = () => props.api.totals(props.sessionID)

  return (
    <box flexDirection="column">
      <text fg={context.theme.text.muted}>TOKEN SPEED</text>
      <text fg={rate() > 0 ? context.theme.text.action.primary.base : context.theme.text.faint}>
        {fmt(rate())} t/s
      </text>
      <text fg={context.theme.text.action.primary.base}>
        {sparkline(props.api.samples(props.sessionID), 28, peak())}
      </text>
      <Show when={totals().tokens > 0}>
        <text fg={context.theme.text.faint}>
          total {fmt(totals().tokens)} tok · {totals().steps} steps
        </text>
      </Show>
    </box>
  )
}

type PanelProps = {
  name: string
  sessionID: string
  width: number
  presentation: string
  focused: boolean
  focus: () => void
  close: () => void
  toggleFullscreen: () => void
}

function SpeedPanel(props: { api: Api; panel: PanelProps }) {
  const context = usePlugin()
  const height = () => clamp((props.panel.presentation === "fullscreen" ? 16 : props.api.settings.chartHeight + 6) - 6, 3, 20)
  const width = () => clamp(props.panel.width - 4, 20, 110)
  const data = () => props.api.samples(props.panel.sessionID)
  const peak = () => Math.max(10, props.api.peak(props.panel.sessionID))
  const rate = () => props.api.rate(props.panel.sessionID)
  const totals = () => props.api.totals(props.panel.sessionID)
  const average = () => {
    const values = data().filter((value) => value > 0)
    return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length
  }
  const seconds = () => Math.round((data().length * props.api.settings.tickMs) / 1000)

  context.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "token-speed.fullscreen",
        title: "Token speed: fullscreen",
        bind: "f",
        run: props.panel.toggleFullscreen,
      },
      {
        id: "token-speed.reset",
        title: "Token speed: reset",
        bind: "r",
        run: () => props.api.reset(props.panel.sessionID),
      },
    ],
  }))

  return (
    <box flexDirection="column" padding={1} gap={0}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={context.theme.text.base}>TOKEN SPEED</text>
        <text fg={context.theme.text.faint}>f — fullscreen · r — reset</text>
      </box>
      <text fg={context.theme.text.muted}>{props.api.title(props.panel.sessionID)}</text>
      <box height={1} />
      <box flexDirection="row" gap={2}>
        <text fg={rate() > 0 ? context.theme.text.action.primary.base : context.theme.text.faint}>
          {fmt(rate())} t/s
        </text>
        <text fg={context.theme.text.faint}>
          peak {props.api.peak(props.panel.sessionID) > 0 ? fmt(props.api.peak(props.panel.sessionID)) : "—"} · avg{" "}
          {average() > 0 ? fmt(average()) : "—"} ·{" "}
          {totals().tokens > 0 ? `total ${fmt(totals().tokens)} tok` : "total —"}
        </text>
      </box>
      <For each={brailleChart(data(), width(), height(), peak())}>
        {(row) => <text fg={context.theme.text.action.primary.base}>{row}</text>}
      </For>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={context.theme.text.faint}>0</text>
        <text fg={context.theme.text.faint}>
          {props.api.peak(props.panel.sessionID) > 0 ? `${fmt(peak())} t/s` : "—"} · {seconds()}s
        </text>
      </box>
      <box height={1} />
      <box flexDirection="row" gap={3}>
        <text fg={context.theme.text.muted}>last step {totals().last > 0 ? `${fmt(totals().last)} t/s` : "—"}</text>
        <text fg={context.theme.text.muted}>ttft {totals().ttft > 0 ? `${totals().ttft.toFixed(2)}s` : "—"}</text>
        <text fg={context.theme.text.muted}>step {totals().duration > 0 ? `${totals().duration.toFixed(1)}s` : "—"}</text>
        <text fg={context.theme.text.muted}>steps {totals().steps}</text>
      </box>
      <text fg={context.theme.text.faint}>скорость оценена по потоку текста и калибруется по usage провайдера</text>
    </box>
  )
}

export default Plugin.define({
  id: "token-speed.tui",
  setup(context) {
    const raw = context.options as Options
    const settings: Settings = {
      tickMs: clamp(Number(raw.tickMs) || 500, 200, 5000),
      historySeconds: clamp(Number(raw.historySeconds) || 60, 10, 600),
      chartHeight: clamp(Number(raw.chartHeight) || 8, 3, 24),
      compactWidth: clamp(Number(raw.compactWidth) || 22, 8, 60),
      tokensPerChar: clamp(Number(raw.tokensPerChar) || 0.25, 0.02, 2),
      includeReasoning: raw.includeReasoning !== false,
      includeToolInput: raw.includeToolInput !== false,
      showFooter: raw.showFooter !== false,
      showSidebar: raw.showSidebar !== false,
    }
    const history = clamp(Math.round((settings.historySeconds * 1000) / settings.tickMs), 8, 4096)

    const [revision, setRevision] = createSignal(0)
    const bump = () => setRevision((value) => value + 1)
    const states = new Map<string, Stats>()

    const create = (): Stats => ({
      samples: [],
      chars: 0,
      stepChars: 0,
      tokensPerChar: settings.tokensPerChar,
      rate: 0,
      peak: 0,
      totalTokens: 0,
      steps: 0,
      stepStart: 0,
      stepDuration: 0,
      lastSpeed: 0,
      ttft: 0,
      lastDelta: 0,
      lastTick: Date.now(),
    })

    const get = (sessionID: string): Stats => {
      let stats = states.get(sessionID)
      if (!stats) {
        stats = create()
        states.set(sessionID, stats)
        if (states.size > 50) {
          const oldest = states.keys().next().value
          if (oldest && oldest !== sessionID) states.delete(oldest)
        }
      }
      return stats
    }

    const addChars = (sessionID: string, count: number) => {
      if (!sessionID || count <= 0) return
      const stats = get(sessionID)
      stats.chars += count
      stats.stepChars += count
      stats.lastDelta = Date.now()
    }

    const reset = (sessionID: string) => {
      states.set(sessionID, create())
      bump()
    }

    const api: Api = {
      settings,
      rate: (id) => (revision(), states.get(id)?.rate ?? 0),
      samples: (id) => (revision(), states.get(id)?.samples ?? []),
      peak: (id) => (revision(), states.get(id)?.peak ?? 0),
      totals: (id) => {
        revision()
        const stats = states.get(id)
        return {
          tokens: stats?.totalTokens ?? 0,
          steps: stats?.steps ?? 0,
          last: stats?.lastSpeed ?? 0,
          ttft: stats?.ttft ?? 0,
          duration: stats?.stepDuration ?? 0,
        }
      },
      title: (id) => context.data.session.get(id)?.title ?? "сессия",
      reset,
    }

    const offs: Array<() => void> = [
      context.data.on("session.text.delta", (event) => addChars(event.data.sessionID, event.data.delta.length)),
      context.data.on("session.step.started", (event) => {
        const stats = get(event.data.sessionID)
        stats.stepStart = Date.now()
        stats.stepChars = 0
        stats.ttft = 0
      }),
      context.data.on("session.step.first-token", (event) => {
        const stats = get(event.data.sessionID)
        if (stats.stepStart > 0) stats.ttft = (Date.now() - stats.stepStart) / 1000
      }),
      context.data.on("session.step.ended", (event) => {
        const stats = get(event.data.sessionID)
        const spent = stats.stepStart > 0 ? Math.max(0.001, (Date.now() - stats.stepStart) / 1000) : 0
        const tokens = (event.data.tokens.output || 0) + (event.data.tokens.reasoning || 0)
        if (tokens > 0) {
          stats.totalTokens += tokens
          stats.steps += 1
          if (spent > 0) {
            stats.stepDuration = spent
            stats.lastSpeed = tokens / spent
          }
          if (stats.stepChars > 0) {
            const ratio = clamp(tokens / stats.stepChars, 0.02, 2)
            stats.tokensPerChar = stats.tokensPerChar * 0.5 + ratio * 0.5
          }
        }
        stats.stepChars = 0
        bump()
      }),
      context.data.on("session.deleted", (event) => {
        states.delete(event.data.sessionID)
        bump()
      }),
    ]

    if (settings.includeReasoning) {
      offs.push(
        context.data.on("session.reasoning.delta", (event) => addChars(event.data.sessionID, event.data.delta.length)),
      )
    }
    if (settings.includeToolInput) {
      offs.push(
        context.data.on("session.tool.input.delta", (event) => addChars(event.data.sessionID, event.data.delta.length)),
      )
    }

    const timer = setInterval(() => {
      const now = Date.now()
      for (const stats of states.values()) {
        const elapsed = Math.max(settings.tickMs / 1000 / 4, (now - stats.lastTick) / 1000)
        const instant = (stats.chars * stats.tokensPerChar) / elapsed
        stats.rate = stats.rate * 0.45 + instant * 0.55
        stats.chars = 0
        stats.lastTick = now
        stats.samples.push(stats.rate)
        if (stats.samples.length > history) stats.samples.splice(0, stats.samples.length - history)
        stats.peak = now - stats.lastDelta > 5000 ? Math.max(10, stats.peak * 0.995) : Math.max(stats.peak, stats.rate)
      }
      if (states.size > 0) bump()
    }, settings.tickMs)

    context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === "token-speed"}>
          <SpeedPanel api={api} panel={panel as PanelProps} />
        </Show>
      ),
    })

    if (settings.showFooter) {
      context.ui.slot({
        append: "prompt.footer.status",
        render: (input) => <FooterSpeed api={api} sessionID={input.sessionID} />,
      })
    }

    if (settings.showSidebar) {
      context.ui.slot({
        append: "sidebar.content",
        render: (input) => <SidebarSpeed api={api} sessionID={input.sessionID} />,
      })
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "token-speed.open",
          title: "Token speed — график токенов/с",
          group: "Token speed",
          palette: true,
          slash: { name: "tps", arguments: true },
          run: (input?: string) => {
            const route = context.ui.router.current()
            if (route.type !== "session") {
              context.ui.toast.show({ message: "График доступен внутри сессии", variant: "warning" })
              return
            }
            if (String(input || "").trim().toLowerCase() === "reset") {
              reset(route.sessionID)
              context.ui.toast.show({ message: "Статистика скорости сброшена" })
              return
            }
            if (!context.ui.panel.open("token-speed")) {
              context.ui.toast.show({ message: "Не удалось открыть панель", variant: "warning" })
            }
          },
        },
      ],
    }))

    return () => {
      clearInterval(timer)
      for (const off of offs) off()
    }
  },
})
