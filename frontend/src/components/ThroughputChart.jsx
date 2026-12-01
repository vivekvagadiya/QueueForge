import { useLayoutEffect, useRef, useState } from 'react'

const HEIGHT = 230
const PAD = { left: 44, right: 8, top: 10, bottom: 26 }
const TICKS = 4

/** Smallest "nice" axis maximum ≥ value (1, 2, 5 × 10^n), never 0. */
const niceMax = (value) => {
  if (value <= 4) return 4
  const pow = 10 ** Math.floor(Math.log10(value))
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (step * pow >= value) return step * pow
  }
  return 10 * pow
}

const timeLabel = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
const fmt = (n) => n.toLocaleString()

/** Container width, tracked with ResizeObserver. */
function useWidth() {
  const ref = useRef(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return undefined
    setWidth(el.clientWidth)
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  return [ref, width]
}

/**
 * Stacked bars (completed + failed) per bucket with a dashed "submitted" line.
 * `points`: `[{ at, completed, failed, submitted }]`, oldest first.
 */
export function ThroughputChart({ points, bucketSeconds }) {
  const [ref, width] = useWidth()
  const [hover, setHover] = useState(null)

  const innerW = Math.max(0, width - PAD.left - PAD.right)
  const innerH = HEIGHT - PAD.top - PAD.bottom
  const n = points.length
  const band = n ? innerW / n : 0
  const gap = Math.max(1, band * 0.28)
  const max = niceMax(Math.max(0, ...points.map((p) => Math.max(p.completed + p.failed, p.submitted))))
  const y = (v) => PAD.top + innerH - (v / max) * innerH
  const labelEvery = Math.max(1, Math.ceil(n / 6))
  const linePoints = points.map((p, i) => `${PAD.left + i * band + band / 2},${y(p.submitted)}`).join(' ')

  const onMove = (event) => {
    const rect = event.currentTarget.getBoundingClientRect()
    const i = Math.floor((event.clientX - rect.left) / band)
    if (i >= 0 && i < n) setHover({ i, x: event.clientX - rect.left + PAD.left, y: event.clientY - rect.top })
  }

  const hovered = hover ? points[hover.i] : null
  const bucketEnd = hovered ? new Date(new Date(hovered.at).getTime() + bucketSeconds * 1000).toISOString() : null
  const tipLeft = hover && hover.x + 190 > width ? hover.x - 180 : hover?.x + 14

  return (
    <div className="chart" ref={ref}>
      {width > 0 && (
        <svg width={width} height={HEIGHT} role="img" aria-label="Jobs completed, failed and submitted over time">
          {Array.from({ length: TICKS + 1 }, (_, t) => {
            const v = (max / TICKS) * t
            return (
              <g key={t}>
                <line
                  className={t ? 'chart-grid' : 'chart-axis'}
                  x1={PAD.left}
                  x2={width - PAD.right}
                  y1={y(v)}
                  y2={y(v)}
                />
                <text className="chart-label" x={PAD.left - 8} y={y(v) + 4} textAnchor="end">
                  {fmt(Math.round(v))}
                </text>
              </g>
            )
          })}
          {hover && <rect className="chart-hover" x={PAD.left + hover.i * band} y={PAD.top} width={band} height={innerH} />}
          {points.map((p, i) => {
            const x = PAD.left + i * band + gap / 2
            const w = Math.max(1, band - gap)
            return (
              <g key={p.at}>
                {p.completed > 0 && (
                  <rect className="bar-completed" x={x} y={y(p.completed)} width={w} height={y(0) - y(p.completed)} rx="1.5" />
                )}
                {p.failed > 0 && (
                  <rect
                    className="bar-failed"
                    x={x}
                    y={y(p.completed + p.failed)}
                    width={w}
                    height={y(0) - y(p.failed)}
                    rx="1.5"
                  />
                )}
                {(n - 1 - i) % labelEvery === 0 && (
                  <text className="chart-label" x={PAD.left + i * band + band / 2} y={HEIGHT - 6} textAnchor="middle">
                    {timeLabel(p.at)}
                  </text>
                )}
              </g>
            )
          })}
          {n > 1 && <polyline className="line-submitted" points={linePoints} />}
          <rect
            x={PAD.left}
            y={PAD.top}
            width={innerW}
            height={innerH}
            fill="transparent"
            onMouseMove={onMove}
            onMouseLeave={() => setHover(null)}
          />
        </svg>
      )}
      {hovered && (
        <div className="chart-tip" style={{ left: tipLeft, top: Math.max(0, hover.y - 20) }} role="presentation">
          <div className="chart-tip-title">
            {timeLabel(hovered.at)} – {timeLabel(bucketEnd)}
          </div>
          <div className="chart-tip-row">
            <span>Completed</span>
            <span className="mono">{fmt(hovered.completed)}</span>
          </div>
          <div className="chart-tip-row">
            <span>Failed</span>
            <span className="mono chart-tip-failed">{fmt(hovered.failed)}</span>
          </div>
          <div className="chart-tip-row">
            <span>Submitted</span>
            <span className="mono">{fmt(hovered.submitted)}</span>
          </div>
        </div>
      )}
    </div>
  )
}
