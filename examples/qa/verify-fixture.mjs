import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const html = await readFile(new URL('./form.html', import.meta.url), 'utf8')
for (const control of ['name', 'save', 'status']) {
  assert.ok(html.includes(`data-testid="${control}"`), `Missing form control: ${control}`)
}
console.log('Verified profile form controls.')
