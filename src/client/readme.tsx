import { useEffect, useState } from 'react'
import { README_ROUTE } from '../status.js'

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function inlineMarkdown(value: string): string {
  let html = escapeHtml(value)
  html = html.replace(/!\[([^\]]*)\]\(([^\s)]+)(?:\s+"([^"]*)")?\)/g, '<img src="$2" alt="$1" title="$3">')
  html = html.replace(/\[([^\]]+)\]\(([^\s)]+)(?:\s+"([^"]*)")?\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer" title="$3">$1</a>')
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>')
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
  html = html.replace(/~~(.+?)~~/g, '<del>$1</del>')
  html = html.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>')
  return html
}

function renderMarkdown(markdown: string): string {
  const lines = markdown.replace(/\r/g, '').split('\n')
  const blocks: string[] = []
  const lineAt = (position: number) => lines[position] ?? ''
  let index = 0

  while (index < lines.length) {
    const line = lineAt(index)
    if (line.trim() === '') { index += 1; continue }

    if (/^\s*```/.test(line)) {
      const language = line.trim().slice(3).trim()
      const code: string[] = []
      index += 1
      while (index < lines.length && !/^\s*```/.test(lineAt(index))) code.push(lineAt(index++))
      if (index < lines.length) index += 1
      blocks.push(`<pre><code${language ? ` class="language-${escapeHtml(language)}"` : ''}>${escapeHtml(code.join('\n'))}</code></pre>`)
      continue
    }

    if (/^\s*</.test(line)) {
      const raw: string[] = []
      while (index < lines.length && lineAt(index).trim() !== '') raw.push(lineAt(index++))
      blocks.push(raw.join('\n'))
      continue
    }

    const heading = /^(#{1,6})\s+(.+)$/.exec(line)
    if (heading) {
      const level = (heading[1] ?? '').length
      blocks.push(`<h${level}>${inlineMarkdown(heading[2] ?? '')}</h${level}>`)
      index += 1
      continue
    }

    if (/^\s*(---+|\*\*\*+|___+)\s*$/.test(line)) {
      blocks.push('<hr>')
      index += 1
      continue
    }

    if (/^\s*>/.test(line)) {
      const quote: string[] = []
      while (index < lines.length && /^\s*>/.test(lineAt(index))) quote.push(lineAt(index++).replace(/^\s*>\s?/, ''))
      blocks.push(`<blockquote><p>${inlineMarkdown(quote.join(' '))}</p></blockquote>`)
      continue
    }

    if (/^\s*[-*+]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line)
      const items: string[] = []
      const pattern = ordered ? /^\s*\d+[.)]\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/
      while (index < lines.length && pattern.test(lineAt(index))) {
        const match = pattern.exec(lineAt(index++))
        if (match) items.push(`<li>${inlineMarkdown(match[1] ?? '')}</li>`)
      }
      blocks.push(`<${ordered ? 'ol' : 'ul'}>${items.join('')}</${ordered ? 'ol' : 'ul'}>`)
      continue
    }

    if (/^\s*\|/.test(line) && index + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lineAt(index + 1))) {
      const rows: string[][] = []
      const cells = (row: string) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim())
      rows.push(cells(lineAt(index)))
      index += 2
      while (index < lines.length && /^\s*\|/.test(lineAt(index))) rows.push(cells(lineAt(index++)))
      const header = `<thead><tr>${(rows[0] ?? []).map((cell) => `<th>${inlineMarkdown(cell)}</th>`).join('')}</tr></thead>`
      const body = `<tbody>${rows.slice(1).map((row) => `<tr>${row.map((cell) => `<td>${inlineMarkdown(cell)}</td>`).join('')}</tr>`).join('')}</tbody>`
      blocks.push(`<div class="dshmcp_readmeTable"><table>${header}${body}</table></div>`)
      continue
    }

    const paragraph = [line]
    index += 1
    while (index < lines.length && lineAt(index).trim() !== '' && !/^(#{1,6}\s|\s*```|\s*[-*+]\s+|\s*\d+[.)]\s+|\s*>|\s*\|)/.test(lineAt(index))) {
      paragraph.push(lineAt(index++))
    }
    blocks.push(`<p>${inlineMarkdown(paragraph.join(' '))}</p>`)
  }

  return blocks.join('\n')
}

/** Render the repository's Chinese README as the Overview tab's source of truth. */
export function ReadmeContent() {
  const [markdown, setMarkdown] = useState<string>()
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let active = true
    void fetch(README_ROUTE, { headers: { accept: 'application/json' }, cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error(`README request failed: ${response.status}`)
        const payload: unknown = await response.json()
        if (typeof payload !== 'object' || payload === null || !('content' in payload) || typeof payload.content !== 'string') {
          throw new Error('README response has an invalid shape')
        }
        if (active) setMarkdown(payload.content)
      })
      .catch(() => {
        if (active) setFailed(true)
      })
    return () => {
      active = false
    }
  }, [])

  if (failed) return <p className="dshmcp_note">无法从插件运行目录读取 README.zh.md。</p>
  if (markdown === undefined) return <p className="dshmcp_note">正在读取 README.zh.md…</p>
  return <article className="dshmcp_readme" dangerouslySetInnerHTML={{ __html: renderMarkdown(markdown) }} />
}
