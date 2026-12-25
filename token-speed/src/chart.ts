export const BLOCKS = [" ", "▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"]
const DOTS = [
  [0x01, 0x02, 0x04, 0x40],
  [0x08, 0x10, 0x20, 0x80],
] as const

export const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

export function fmt(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0"
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`
  if (value >= 100) return value.toFixed(0)
  return value.toFixed(1)
}

/** Single-line sparkline, one character per sample. */
export function sparkline(samples: number[], width: number, scale: number): string {
  const data = samples.slice(-width)
  let line = " ".repeat(Math.max(0, width - data.length))
  for (const value of data) {
    line += BLOCKS[Math.round(clamp(value / scale, 0, 1) * 8)]
  }
  return line
}

/** Connected braille line chart: 2x4 dots per character cell. */
export function brailleChart(samples: number[], width: number, height: number, scale: number): string[] {
  const dotWidth = width * 2
  const dotHeight = height * 4
  const data = samples.slice(-dotWidth)
  const values = new Array(Math.max(0, dotWidth - data.length)).fill(0).concat(data)
  const cells: Uint16Array[] = Array.from({ length: height }, () => new Uint16Array(width))
  const yOf = (value: number) => Math.round((1 - clamp(value / scale, 0, 1)) * (dotHeight - 1))

  let previous = yOf(values[0] ?? 0)
  for (let x = 0; x < dotWidth; x++) {
    const y = yOf(values[x])
    for (let dot = Math.min(previous, y); dot <= Math.max(previous, y); dot++) {
      cells[Math.floor(dot / 4)][Math.floor(x / 2)] |= DOTS[x % 2][dot % 4]
    }
    previous = y
  }

  return cells.map((row) => Array.from(row, (value) => String.fromCharCode(0x2800 + value)).join(""))
}
