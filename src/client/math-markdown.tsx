/**
 * Publication-grade Markdown + True KaTeX MathML + Swarm tag/mention renderer (`v0.3.0`).
 *
 * Uses `katex.renderToString(expr, { output: 'mathml', displayMode, throwOnError: false })`
 * which renders true stacked fractions, matrices, integrals, and sums via native browser MathML
 * with zero external `.woff2` font requests (works seamlessly inside DSH client modules & standalone).
 * Keeps `formatLatexToUnicode` as a graceful text fallback.
 */
import katex from 'katex'
import type { ReactNode } from 'react'

const LATEX_SYMBOLS: Record<string, string> = {
  '\\alpha': 'α', '\\beta': 'β', '\\gamma': 'γ', '\\delta': 'δ', '\\epsilon': 'ε', '\\varepsilon': 'ε',
  '\\zeta': 'ζ', '\\eta': 'η', '\\theta': 'θ', '\\lambda': 'λ', '\\mu': 'μ', '\\nu': 'ν', '\\xi': 'ξ',
  '\\pi': 'π', '\\rho': 'ρ', '\\sigma': 'σ', '\\tau': 'τ', '\\phi': 'φ', '\\varphi': 'φ', '\\chi': 'χ',
  '\\psi': 'ψ', '\\omega': 'ω', '\\Gamma': 'Γ', '\\Delta': 'Δ', '\\Theta': 'Θ', '\\Lambda': 'Λ',
  '\\Pi': 'Π', '\\Sigma': 'Σ', '\\Phi': 'Φ', '\\Psi': 'Ψ', '\\Omega': 'Ω', '\\sum': '∑', '\\prod': '∏',
  '\\int': '∫', '\\infty': '∞', '\\partial': '∂', '\\nabla': '∇', '\\times': '×', '\\cdot': '·',
  '\\pm': '±', '\\mp': '∓', '\\leq': '≤', '\\le': '≤', '\\geq': '≥', '\\ge': '≥', '\\neq': '≠',
  '\\approx': '≈', '\\equiv': '≡', '\\sim': '∼', '\\to': '→', '\\rightarrow': '→', '\\leftarrow': '←',
  '\\Rightarrow': '⇒', '\\Leftrightarrow': '⇔', '\\in': '∈', '\\notin': '∉', '\\subset': '⊂',
  '\\subseteq': '⊆', '\\cup': '∪', '\\cap': '∩', '\\forall': '∀', '\\exists': '∃', '\\emptyset': '∅',
  '\\mathbb{R}': 'ℝ', '\\mathbb{Z}': 'ℤ', '\\mathbb{N}': 'ℕ', '\\mathbb{C}': 'ℂ', '\\mathbb{E}': '𝔼',
  '\\mathcal{O}': '𝒪',
}

const SUP_MAP: Record<string, string> = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
  '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾', 'n': 'ⁿ', 'i': 'ⁱ', 'k': 'ᵏ', 'T': 'ᵀ',
}

const SUB_MAP: Record<string, string> = {
  '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
  '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎', 'i': 'ᵢ', 'j': 'ⱼ', 'k': 'ₖ', 'n': 'ₙ', 't': 'ₜ',
}

function toSuper(s: string): string {
  const chars = [...s]
  if (chars.every((c) => c in SUP_MAP)) return chars.map((c) => SUP_MAP[c]!).join('')
  return `^(${s})`
}

function toSub(s: string): string {
  const chars = [...s]
  if (chars.every((c) => c in SUB_MAP)) return chars.map((c) => SUB_MAP[c]!).join('')
  return `_${s}`
}

export function formatLatexToUnicode(raw: string): string {
  let out = raw.trim()
  for (let pass = 0; pass < 3; pass += 1) {
    out = out.replace(/\\(?:text|mathrm|mathbf|mathit|operatorname)\{([^{}]*)\}/g, '$1')
  }
  out = out.replace(/\\(log|ln|exp|sin|cos|tan|max|min|arg|sup|inf|lim|det)\b/g, '$1')
  out = out.replace(/\\left|\\right/g, '')
  for (const [cmd, glyph] of Object.entries(LATEX_SYMBOLS)) {
    out = out.split(cmd).join(glyph)
  }
  out = out.replace(/\^\{([^{}]+)\}/g, (_m, g: string) => toSuper(g))
  out = out.replace(/\^([0-9a-zA-Z+-])/g, (_m, g: string) => toSuper(g))
  out = out.replace(/_\{([^{}]+)\}/g, (_m, g: string) => toSub(g))
  out = out.replace(/_([0-9a-zA-Z+-])/g, (_m, g: string) => toSub(g))
  for (let pass = 0; pass < 3; pass += 1) {
    out = out.replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '($1) / ($2)')
    out = out.replace(/\\sqrt\{([^{}]+)\}/g, '√($1)')
  }
  out = out.replace(/[{}]/g, '')
  return out.replace(/\s{2,}/g, ' ').trim()
}

export function renderKatexMathMl(latex: string, displayMode: boolean): string | null {
  try {
    return katex.renderToString(latex.trim(), {
      displayMode,
      output: 'mathml',
      throwOnError: true,
      strict: 'ignore',
      trust: false,
    })
  } catch {
    return null
  }
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const tokens: ReactNode[] = []
  const re =
    /(`[^`]+`)|(\$[^$\n]+\$)|(\\\([\s\S]+?\\\))|(\*\*[^*]+\*\*)|(\[(?:reject|done|retro-required|rfc|blocked|failover)\])|(@[a-zA-Z0-9_-]{2,40})/gi
  let last = 0
  let idx = 0
  for (const match of text.matchAll(re)) {
    const start = match.index ?? 0
    if (start > last) {
      tokens.push(text.slice(last, start))
    }
    const full = match[0]
    const k = `${keyPrefix}-${idx++}`
    if (match[1]) {
      tokens.push(<code key={k}>{full.slice(1, -1)}</code>)
    } else if (match[2] || match[3]) {
      const expr = match[2] ? full.slice(1, -1) : full.slice(2, -2)
      const html = renderKatexMathMl(expr, false)
      if (html) {
        tokens.push(
          <span
            key={k}
            className="dsh-swarm-math-inline"
            title={full}
            dangerouslySetInnerHTML={{ __html: html }}
          />,
        )
      } else {
        tokens.push(
          <span key={k} className="dsh-swarm-math-inline" title={full}>
            {formatLatexToUnicode(expr)}
          </span>,
        )
      }
    } else if (match[4]) {
      tokens.push(<strong key={k}>{full.slice(2, -2)}</strong>)
    } else if (match[5]) {
      const kind = full.slice(1, -1).toLowerCase()
      tokens.push(
        <span key={k} className="dsh-swarm-tag-pill" data-kind={kind}>
          {full}
        </span>,
      )
    } else if (match[6]) {
      tokens.push(
        <span key={k} className="dsh-swarm-mention">
          {full}
        </span>,
      )
    }
    last = start + full.length
  }
  if (last < text.length) {
    tokens.push(text.slice(last))
  }
  return tokens
}

export function MathMarkdown({ text }: { text: string }): ReactNode {
  const blocks: ReactNode[] = []
  const segmentRe = /(```[\s\S]*?```|\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\])/g
  const parts = text.split(segmentRe)

  parts.forEach((part, pIdx) => {
    if (!part) return
    if (part.startsWith('```') && part.endsWith('```')) {
      const inner = part.slice(3, -3).replace(/^[a-zA-Z0-9_-]*\r?\n/, '')
      blocks.push(
        <pre key={`code-${pIdx}`}>
          <code>{inner}</code>
        </pre>,
      )
      return
    }
    if ((part.startsWith('$$') && part.endsWith('$$')) || (part.startsWith('\\[') && part.endsWith('\\]'))) {
      const formula = part.slice(2, -2)
      const html = renderKatexMathMl(formula, true)
      if (html) {
        blocks.push(
          <div
            key={`math-${pIdx}`}
            className="dsh-swarm-math-block"
            title={formula.trim()}
            dangerouslySetInnerHTML={{ __html: html }}
          />,
        )
      } else {
        blocks.push(
          <div key={`math-${pIdx}`} className="dsh-swarm-math-block" title={formula.trim()}>
            {formatLatexToUnicode(formula)}
          </div>,
        )
      }
      return
    }

    const lines = part.split(/\r?\n/)
    let listItems: ReactNode[] = []
    const flushList = (tag: string) => {
      if (listItems.length > 0) {
        blocks.push(
          <ul key={`ul-${pIdx}-${tag}`} style={{ margin: '4px 0', paddingLeft: 18 }}>
            {listItems}
          </ul>,
        )
        listItems = []
      }
    }

    lines.forEach((line, lIdx) => {
      const trimmed = line.trim()
      if (!trimmed) {
        flushList(String(lIdx))
        return
      }
      if (/^[-*•]\s+/.test(trimmed)) {
        listItems.push(
          <li key={`li-${pIdx}-${lIdx}`}>{renderInline(trimmed.replace(/^[-*•]\s+/, ''), `li-${pIdx}-${lIdx}`)}</li>,
        )
        return
      }
      flushList(String(lIdx))
      if (/^#{1,3}\s+/.test(trimmed)) {
        const headingText = trimmed.replace(/^#{1,3}\s+/, '')
        blocks.push(
          <div key={`h-${pIdx}-${lIdx}`} style={{ fontWeight: 700, fontSize: 13.5, margin: '4px 0', color: '#f8fafc' }}>
            {renderInline(headingText, `h-${pIdx}-${lIdx}`)}
          </div>,
        )
      } else {
        blocks.push(<p key={`p-${pIdx}-${lIdx}`}>{renderInline(trimmed, `p-${pIdx}-${lIdx}`)}</p>)
      }
    })
    flushList('end')
  })

  return <div className="dsh-swarm-md">{blocks}</div>
}
