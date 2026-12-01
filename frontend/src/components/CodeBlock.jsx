import { useEffect, useRef, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { prettyJson } from '../utils/format.js'

/** Copies `text` to the clipboard; shows "Copied" briefly. */
export function CopyButton({ text, label = 'Copy', className = '' }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef(null)
  useEffect(() => () => clearTimeout(timer.current), [])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      clearTimeout(timer.current)
      timer.current = setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard unavailable (insecure origin, permissions): nothing to do.
    }
  }

  return (
    <button type="button" className={`copy-button ${className}`.trim()} onClick={copy} aria-label={copied ? 'Copied' : label}>
      {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
      <span>{copied ? 'Copied' : label}</span>
    </button>
  )
}

// Strings (keys when followed by a colon), literals and numbers in pretty-printed JSON.
const TOKEN = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g

/** Syntax-coloured JSON as React nodes (no innerHTML). */
function highlight(text) {
  const out = []
  let last = 0
  for (const m of text.matchAll(TOKEN)) {
    if (m.index > last) out.push(text.slice(last, m.index))
    const [whole, str, colon, literal, num] = m
    if (str !== undefined) {
      out.push(
        <span key={m.index} className={colon ? 'json-key' : 'json-string'}>
          {str}
        </span>
      )
      if (colon) out.push(colon)
    } else if (literal !== undefined) {
      out.push(
        <span key={m.index} className="json-literal">
          {literal}
        </span>
      )
    } else if (num !== undefined) {
      out.push(
        <span key={m.index} className="json-number">
          {num}
        </span>
      )
    } else {
      out.push(whole)
    }
    last = m.index + whole.length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

/** Titled JSON panel with a copy button. `value` null/undefined shows `empty`. */
export function JsonPanel({ title, value, empty = '—', tone }) {
  const hasValue = value !== null && value !== undefined
  const text = hasValue ? prettyJson(value) : ''
  return (
    <section className={`card card-flush code-panel${tone ? ` code-panel-${tone}` : ''}`} aria-label={title}>
      <div className="code-panel-head">
        <h2>{title}</h2>
        {hasValue && <CopyButton text={text} label={`Copy ${title.toLowerCase()}`} />}
      </div>
      {hasValue ? <pre className="code-view">{highlight(text)}</pre> : <p className="card-empty">{empty}</p>}
    </section>
  )
}
