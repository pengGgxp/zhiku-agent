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
if (failures.length) throw Error(`请核对界面规范入口：${failures.join(', ')}`)
console.log(`界面规范入口检查通过：${canonical}`)
