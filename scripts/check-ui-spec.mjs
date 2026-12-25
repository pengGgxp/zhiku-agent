import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

// 检查已跟踪文件，避免历史规范恢复为开发入口。
const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean)
const canonical = 'docs/ui-ux-spec.md'
const retired = ['design-system', 'design-qa', 'information-architecture', 'admin-experience',
  'logo-and-icon-direction', 'ui-design-and-acceptance'].map(name => `${name}.md`)
const failures = []
if (!files.includes(canonical)) failures.push(canonical)
for (const path of files) {
  if (!/\.(md|mdx|mdc|css|tsx?|m?js|html)$/i.test(path)) continue
  const text = readFileSync(path, 'utf8')
  if (retired.some(name => path.split('/').at(-1) === name || text.includes(name))) failures.push(path)
  if (['AGENTS.md', 'frontend/AGENTS.md', 'README.md'].includes(path) && !text.includes(canonical)) failures.push(path)
  if (path !== canonical && /\.md[xc]?$/.test(path) &&
      /^#\s+.*(?:设计系统|(?:视觉|交互|界面|体验|UI\/?UX)\s*规范|design system)/im.test(text)) failures.push(path)
}
// 传入基线时检查本次新增声明，避免把旧页面的一次性清理作为前置条件。
const base = process.argv[2]
if (base) {
  const diff = execFileSync('git', ['diff', '--no-color', '-U0', base, '--', 'frontend/app', 'frontend/features', 'frontend/components'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  let path
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ b/')) path = line.slice(6)
    if (!path || !line.startsWith('+') || !/\.(css|tsx?)$/.test(path)) continue
    const localTheme = /prefers-color-scheme|color-scheme\s*:|localStorage\..*theme|dataset\.theme\b/i.test(line)
    const literal = /(?:color|background|border|outline|fill|stroke)\s*:\s*[^;{}]*(?:#[\da-f]{3,8}\b|(?:rgb|hsl)a?\(|\b(?:white|black)\b)/i.test(line)
    if ((localTheme && !['frontend/app/layout.tsx', 'frontend/components/ui/theme.tsx'].includes(path)) ||
        (literal && path.endsWith('.css'))) failures.push(`${path}: ${line.slice(1, 160)}`)
  }
}
if (failures.length) throw Error(`请核对界面规范入口与主题：${failures.join(', ')}`)
console.log(`界面规范入口检查通过：${canonical}`)
