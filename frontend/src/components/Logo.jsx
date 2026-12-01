/** QueueForge mark: a rounded square with three "queue" lines. Colors follow the theme tokens. */
export function LogoMark({ size = 28 }) {
  return (
    <svg className="logo-mark" width={size} height={size} viewBox="0 0 28 28" aria-hidden="true" focusable="false">
      <rect width="28" height="28" rx="7" fill="var(--primary)" />
      <path d="M8 10h12M8 14h8M8 18h10" stroke="var(--primary-text)" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  )
}

export function Logo({ size, className = '' }) {
  return (
    <span className={`brand ${className}`.trim()}>
      <LogoMark size={size} />
      <span className="brand-name">QueueForge</span>
    </span>
  )
}
