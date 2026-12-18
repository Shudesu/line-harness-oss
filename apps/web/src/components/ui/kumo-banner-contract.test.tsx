import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderToStaticMarkup } from 'react-dom/server'
import * as jsxRuntime from 'react/jsx-runtime'
import { Banner } from '@cloudflare/kumo/components/banner'
import { Button } from '@cloudflare/kumo/components/button'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const src = fileURLToPath(new URL('../..', import.meta.url))
const sources = readdirSync(src, { recursive: true, encoding: 'utf8' })
  .filter((path) => path.endsWith('.tsx') && !path.endsWith('.test.tsx'))
  .map((path) => ts.createSourceFile(path, readFileSync(join(src, path), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX))

function banners(source: ts.SourceFile) {
  const found: (ts.JsxElement | ts.JsxSelfClosingElement)[] = []
  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(source) === 'Banner') found.push(node)
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(source) === 'Banner') found.push(node)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

// Render the warning JSX from the actual modal with the installed Kumo components.
// Extracting just the banner avoids Dialog's browser portal and unrelated API effects;
// mocking Banner itself would hide this regression.
function renderWarning(submitting: boolean) {
  const source = sources.find((file) => file.fileName.endsWith('edit-route-modal.tsx'))!
  const warning = banners(source).find((node) => node.getText(source).includes('配信されない設定です'))!
  const { outputText } = ts.transpileModule(`const view = (${warning.getText(source)});`, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const view = new Function('require', 'exports', 'Banner', 'Button', 'warning', 'submitting', 'doSave', `${outputText}\nreturn view;`)(
    () => jsxRuntime, {}, Banner, Button, '何も配信されません。続行しますか?', submitting, () => {},
  )
  return renderToStaticMarkup(view)
}

describe('Kumo Banner content contract', () => {
  it('renders the explicit save action together with the delivery warning', () => {
    const html = renderWarning(false)
    expect(html).toContain('配信されない設定です')
    expect(html).toContain('何も配信されません。続行しますか?')
    expect(html).toMatch(/<button\b[^>]*>[\s\S]*?それでも保存[\s\S]*?<\/button>/)
    expect(html).not.toMatch(/<button\b[^>]*\sdisabled=""/)
  })

  it('keeps the save action visible but disabled while saving', () => {
    const html = renderWarning(true)
    expect(html).toContain('それでも保存')
    expect(html).toMatch(/<button\b[^>]*\sdisabled=""/)
  })

  it('does not put content in children that title/description will hide', () => {
    const hidden = sources.flatMap((source) => banners(source).flatMap((node) => {
      if (!ts.isJsxElement(node)) return []
      const structured = node.openingElement.attributes.properties.some((attr) =>
        ts.isJsxAttribute(attr) && ['title', 'description'].includes(attr.name.getText(source)),
      )
      const hasContent = node.children.some((child) =>
        ts.isJsxText(child) ? child.text.trim().length > 0 : !ts.isJsxExpression(child) || !!child.expression,
      )
      return structured && hasContent
        ? [`${source.fileName}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`]
        : []
    }))
    expect(hidden).toEqual([])
  })
})
