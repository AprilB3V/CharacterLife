import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { assembleRuntime } from '../../api/runtime-factory.ts'
import { createConsoleServer } from '../server.ts'
import { createModelApi } from '../model-api.ts'

const WINDOWS = process.platform === 'win32'
const SECRET = 'test-only/秘密+value-9876'
const DRAFT = { preset: 'custom', baseUrl: 'https://vendor.invalid/v1', model: 'demo' }

function settingsFile(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), 'cl-console-keys-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    return join(dir, 'model-settings.json')
}

function fixture(t: TestContext, path: string | null, env: NodeJS.ProcessEnv = {}) {
    const runtime = assembleRuntime({ dbPath: ':memory:', auditFile: null, worldId: 'keys-test', modelSettingsPath: path })
    t.after(() => runtime.close())
    const headers: Array<string | null> = []
    const fetchImpl: typeof fetch = async (url, init) => {
        headers.push(new Headers(init?.headers).get('authorization'))
        return Response.json(String(url).endsWith('/models') ? { data: [{ id: 'demo' }] } : { choices: [{ message: { content: 'ok' } }] })
    }
    const options = { env, fetchImpl }
    return { runtime, options, api: createModelApi(runtime, options), headers }
}

test('a saved key is absent from disk, can be reused on its origin and is omitted from the console response', { skip: !WINDOWS }, async t => {
    const path = settingsFile(t)
    const { api, headers } = fixture(t, path)
    const saved = await api.save({ ...DRAFT, apiKey: SECRET, activate: true })
    const disk = readFileSync(path, 'utf8')
    assert.ok(!disk.includes(SECRET), 'the settings file contains the cleartext key')
    const stored = JSON.parse(disk).profiles[0]
    assert.equal(stored.apiKey, undefined)
    // Check interoperability with Windows itself, independently of the console's decryptor.
    const decrypted = execFileSync(join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'
            Add-Type -AssemblyName System.Security
            $blob = [Convert]::FromBase64String([Console]::In.ReadToEnd())
            $origin = [Text.Encoding]::UTF8.GetBytes('https://vendor.invalid')
            [Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($blob, $origin, 'CurrentUser')))`],
        { input: stored.apiKeyDpapi.blob, encoding: 'utf8', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    assert.equal(Buffer.from(decrypted, 'base64').toString('utf8'), SECRET)
    const info = await api.describe()
    assert.equal(info.profiles[0]?.keyHint, '••••9876')
    assert.equal(info.profiles[0]?.keySource, 'stored')
    assert.ok(!JSON.stringify(info).includes(stored.apiKeyDpapi.blob))
    const edit = { ...DRAFT, id: saved.id }
    // Use an ASCII key for the Authorization header on subsequent requests.
    await api.save({ ...edit, apiKey: 'test-only+replacement/4321' })
    await api.models(edit)
    await api.test(edit)
    assert.deepEqual(headers, ['Bearer test-only+replacement/4321', 'Bearer test-only+replacement/4321'])
    await assert.rejects(api.models({ ...edit, baseUrl: 'https://other.invalid/v1' }))
    assert.equal(headers.length, 2)
    await api.save({ ...edit, apiKey: '', model: 'edited' })
    const restarted = fixture(t, path)
    const server = createConsoleServer({ runtime: restarted.runtime, model: restarted.options, token: 'console-test-token-1234', port: 0 })
    await server.listen()
    t.after(() => server.close())
    assert.equal(restarted.runtime.chatModel.model, 'edited')
    await restarted.runtime.chatModel.complete({ system: 'test', messages: [], temperature: 0, maxTokens: 8, jsonMode: false })
    assert.deepEqual(restarted.headers, ['Bearer test-only+replacement/4321'])
})

test('console startup migrates legacy direct keys while leaving environment references by name', { skip: !WINDOWS }, async t => {
    const path = settingsFile(t)
    const profile = { ...DRAFT, label: 'legacy', id: 'legacy', updatedAt: '' }
    writeFileSync(path, JSON.stringify({ version: 1, active: 'legacy', profiles: [
        { ...profile, apiKey: SECRET }, { ...profile, id: 'env', apiKeyEnv: 'MODEL_TEST_KEY' },
    ] }))
    const { runtime, options } = fixture(t, path, { MODEL_TEST_KEY: 'environment-test-only' })
    const server = createConsoleServer({ runtime, model: options, token: 'console-test-token-1234', port: 0 })
    await server.listen()
    t.after(() => server.close())
    const disk = readFileSync(path, 'utf8')
    assert.ok(!disk.includes(SECRET), 'launching the console must retire the legacy key')
    assert.ok(!disk.includes('environment-test-only'))
    assert.equal(JSON.parse(disk).profiles[1].apiKeyEnv, 'MODEL_TEST_KEY')
    assert.equal(runtime.chatModel.source, 'console:legacy')
})

test('a concurrent settings change during migration wins over the old active connection', { skip: !WINDOWS }, async t => {
    const path = settingsFile(t)
    const profile = { ...DRAFT, id: 'legacy', label: 'legacy', updatedAt: '', apiKey: 'old-migration-test' }
    writeFileSync(path, JSON.stringify({ version: 1, active: 'legacy', profiles: [profile] }))
    const { api, runtime } = fixture(t, path)
    const initializing = api.initialize()
    await new Promise<void>(resolve => setImmediate(resolve))
    const replacement = JSON.stringify({ version: 1, active: null, profiles: [] })
    writeFileSync(path, replacement)
    await initializing
    assert.equal(readFileSync(path, 'utf8'), replacement)
    assert.notEqual(runtime.chatModel.source, 'console:legacy')
})

test('automatic migration preserves the original file if part of it cannot be understood', async t => {
    const path = settingsFile(t)
    const valid = { ...DRAFT, id: 'legacy', label: 'legacy', updatedAt: '', apiKey: 'migration-fixture-key' }
    for (const data of [
        { version: 1, active: null, profiles: [valid, { id: 'incomplete' }] },
        { version: 2, active: null, profiles: [valid] },
    ]) {
        const original = JSON.stringify(data)
        writeFileSync(path, original)
        const { api } = fixture(t, path)
        await api.initialize()
        assert.equal(readFileSync(path, 'utf8'), original)
        await assert.rejects(api.remove('legacy'), { code: 'INVALID_SETTINGS' })
    }
})

test('a failed save does not switch the running model', async t => {
    const { api, runtime } = fixture(t, null)
    const original = runtime.chatModel.inner
    await assert.rejects(async () => api.save({ ...DRAFT, apiKey: 'transient-test-only', activate: true }))
    assert.equal(runtime.chatModel.inner, original)
})

test('custom local connections omit Authorization for the model list and chat', async t => {
    const path = settingsFile(t)
    const { api, headers } = fixture(t, path)
    const local = { ...DRAFT, baseUrl: 'http://ollama.localhost:11434/v1/chat/completions' }
    const saved = await api.save({ ...local, activate: true })
    await api.models({ ...local, id: saved.id })
    await api.test({ ...local, id: saved.id })
    assert.deepEqual(headers, [null, null])
    assert.equal((await api.describe()).profiles[0]?.keySource, 'not-needed')
    await assert.rejects(api.models({ ...local, baseUrl: 'http://ollama.localhost.invalid/v1' }))
})

test('an encrypted key cannot follow a changed origin on disk; the console can replace or delete it', { skip: !WINDOWS }, async t => {
    const path = settingsFile(t)
    const { api } = fixture(t, path)
    const draft = { ...DRAFT, preset: 'ollama', baseUrl: 'http://localhost:1234/v1' }
    const saved = await api.save({ ...draft, apiKey: 'test-key-for-one-origin', activate: true })
    const settings = JSON.parse(readFileSync(path, 'utf8'))
    settings.profiles[0].baseUrl = 'http://127.0.0.1:9999/v1'
    writeFileSync(path, JSON.stringify(settings))
    const restarted = fixture(t, path)
    const server = createConsoleServer({ runtime: restarted.runtime, model: restarted.options, token: 'console-test-token-1234', port: 0 })
    await server.listen()
    t.after(() => server.close())
    assert.notEqual(restarted.runtime.chatModel.source, `console:${saved.id}`)
    const wrongOrigin = { ...draft, id: saved.id, baseUrl: settings.profiles[0].baseUrl }
    await assert.rejects(restarted.api.models(wrongOrigin), { code: 'DPAPI_FAILED' })
    assert.equal(restarted.headers.length, 0)
    await restarted.api.save({ ...wrongOrigin, apiKey: 'replacement-test-key' })
    await restarted.api.models(wrongOrigin)
    assert.deepEqual(restarted.headers, ['Bearer replacement-test-key'])
    await restarted.api.remove(saved.id)
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).profiles, [])
})

test('choosing an environment variable replaces the saved key or reports the missing name', { skip: !WINDOWS }, async t => {
    const path = settingsFile(t)
    const { api, headers } = fixture(t, path, { TEST_MODEL_KEY: 'test-environment-key' })
    const saved = await api.save({ ...DRAFT, apiKey: 'old-test-key' })
    const edit = { ...DRAFT, id: saved.id, keyMode: 'env' }
    await assert.rejects(api.save(edit), { code: 'MISSING_KEY' })
    await api.save({ ...edit, apiKeyEnv: 'TEST_MODEL_KEY' })
    const disk = readFileSync(path, 'utf8')
    assert.ok(!disk.includes('test-environment-key'))
    assert.equal(JSON.parse(disk).profiles[0].apiKeyDpapi, undefined)
    await api.models({ ...DRAFT, id: saved.id })
    assert.deepEqual(headers, ['Bearer test-environment-key'])
})

test('vendor error bodies containing credentials do not reach the console', async t => {
    const { runtime } = fixture(t, null)
    const key = 'test-provider-echo'
    const api = createModelApi(runtime, { env: {}, fetchImpl: async () => new Response('Invalid Bearer ' + key, { status: 401 }) })
    for (const operation of [api.models, api.test]) {
        await assert.rejects(operation({ ...DRAFT, apiKey: key }), (error: Error) => error.message.includes('401') && !error.message.includes(key))
    }
})

test('HTTP save, activate, use-env and delete return the committed state under concurrent saves', async t => {
    const path = settingsFile(t)
    const key = 'http-fixture-key-7890'
    const { runtime, options } = fixture(t, path, { TEST_MODEL_KEY: key })
    const token = 'console-http-fixture-token'
    const server = createConsoleServer({ runtime, model: options, token, port: 0 })
    const { url } = await server.listen()
    t.after(() => server.close())
    async function request(route: string, body?: object) {
        const response = await fetch(url + '/api/model' + route, { method: body ? 'POST' : 'GET',
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) })
        assert.equal(response.status, 200)
        const result = await response.text()
        assert.ok(!result.includes(key))
        return JSON.parse(result)
    }
    const [remote, local] = await Promise.all([
        request('/profiles', { ...DRAFT, ...(WINDOWS ? { apiKey: key } : { apiKeyEnv: 'TEST_MODEL_KEY' }), activate: true }),
        request('/profiles', { ...DRAFT, model: 'local', baseUrl: 'http://localhost:1234/v1', keyMode: 'none' }),
    ])
    assert.equal((await request('')).profiles.length, 2)
    assert.equal(runtime.chatModel.source, 'console:' + remote.id)
    await request('/profiles/' + local.id + '/activate', {})
    assert.equal((await request('')).active, local.id)
    await request('/use-env', {})
    assert.equal((await request('')).active, null)
    await request('/profiles/' + remote.id + '/delete', {})
    const disk = readFileSync(path, 'utf8')
    assert.ok(!disk.includes(key))
    assert.deepEqual(JSON.parse(disk).profiles.map((item: { id: string }) => item.id), [local.id])
})

test('on other platforms a direct key can be tested but only environment or keyless profiles can be saved', { skip: WINDOWS }, async t => {
    const path = settingsFile(t)
    const { api, runtime } = fixture(t, path, { TEST_MODEL_KEY: 'env-test-only' })
    const original = runtime.chatModel.inner
    await api.test({ ...DRAFT, apiKey: 'one-off-key' })
    await assert.rejects(api.save({ ...DRAFT, apiKey: 'one-off-key', activate: true }), { code: 'DPAPI_UNAVAILABLE' })
    assert.equal(runtime.chatModel.inner, original)
    await api.save({ ...DRAFT, apiKeyEnv: 'TEST_MODEL_KEY', activate: true })
    const disk = readFileSync(path, 'utf8')
    assert.ok(!disk.includes('one-off-key') && !disk.includes('env-test-only'))
})
