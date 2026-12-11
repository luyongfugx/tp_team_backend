import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, truncate } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installErrorFileLogger } from './error-file-logger.mjs'

test('archives errors and stacks without request objects or configured secrets; survives rotation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'team-error-log-'))
  const file = join(dir, 'error.log'), output = []
  const target = Object.fromEntries(['log','warn','error'].map(k => [k, (...args) => output.push(args)]))
  try {
    const logger = installErrorFileLogger({ file, target, env: { API_KEY: 'private-secret-value' } })
    target.log('ordinary info')
    target.log('[app/photo/upload] error:', Object.assign(new Error('Column location too long'), { code: 'P2000' }))
    target.error('upstream private-secret-value Bearer abcdef', { password: 'never-store-this', body: { email: 'private@example.test' }, status: 500 })
    await logger.flush()
    const text = await readFile(file, 'utf8'), records = text.trim().split('\n').map(JSON.parse)
    assert.equal(records.length, 2)
    assert.equal(records[0].args[1].code, 'P2000')
    assert.match(records[0].args[1].stack, /Column location too long/)
    assert.doesNotMatch(text, /private-secret-value|abcdef|never-store-this|private@example/)
    assert.equal(output.length, 3)
    await truncate(file)
    target.warn('after rotation')
    await logger.flush()
    assert.match(await readFile(file, 'utf8'), /after rotation/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('file failures do not reject logging or suppress console errors', async () => {
  const output = [], target = Object.fromEntries(['log','warn','error'].map(k => [k, (...args) => output.push(args)]))
  const logger = installErrorFileLogger({ file: '/dev/null/error.log', target, env: {} })
  target.error('still visible')
  await logger.flush()
  assert.equal(output[0][0], 'still visible')
  assert.ok(output.some(args => /unavailable/.test(args[0])))
})
