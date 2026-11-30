import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assembleRuntime } from '../src/api/runtime-factory.ts'
import { createApiServer } from '../src/api/server.ts'
import { createGroupListener } from '../src/adapters/onebot/group-listener.ts'
import { identityKey } from '../src/api/gateway.ts'
import { MockProvider } from '../src/conversation/providers/mock.ts'
import { ManualClock } from '../src/kernel/util/clock.ts'
import { SOCIAL_STATE_KEY } from '../src/kernel/social/index.ts'
import { socialSpeaker } from '../src/runtime/instance-runtime.ts'
import type { LLMProvider, LLMRequest } from '../src/types.ts'
import { measureReply } from '../experiments/social-t1/metrics.ts'

function extractor(extract: (req: LLMRequest) => Promise<object>): LLMProvider {
    return { name: 'test', model: 'test', async complete(req) {
        return { text: JSON.stringify(await extract(req)), provider: 'test', model: 'test', usage: null, latencyMs: 0 }
    } }
}

function signal() {
    let resolve!: () => void
    const promise = new Promise<void>(done => { resolve = done })
    return { promise, resolve }
}

test('T1 metrics count self-report sentences and checks of an existing hypothesis', () => {
    assert.deepEqual(measureReply('这个我记下了，我会记住的。下次再聊。'), { selfReport: 1, check: 0 })
    assert.deepEqual(measureReply('你看的就是窗边那本？你是不是累了？'), { selfReport: 0, check: 2 })
    assert.deepEqual(measureReply('我去拿书。选散文还是游记？'), { selfReport: 0, check: 0 })
})

test('private reply is delivered before extraction, and /newsession clears a late sensitive inference', { timeout: 5000 }, async () => {
    const started = signal()
    const release = signal()
    const sent: string[] = []
    const socialExtractor = extractor(async req => {
        const about = /- id=(\w+)/.exec(req.messages[0]!.content)![1]
        started.resolve()
        await release.promise
        return { evidence: [{ about, kind: 'emotion', claim: '测试敏感揣测', sensitive: true, direction: 'support', strength: 'stated' },
            { about, kind: 'preference', claim: '喜欢散文', direction: 'support', strength: 'stated' }] }
    })
    const runtime = assembleRuntime({ dbPath: ':memory:', worldId: 'private', social: true, socialExtractor,
        provider: new MockProvider(), onebot: { baseUrl: 'https://onebot.invalid', transport: { async request(req) {
            sent.push(String((req.body as { message: string }).message))
            return { status: 200, body: { status: 'ok', retcode: 0, data: { message_id: sent.length } } }
        } } } })
    const event = { post_type: 'message', message_type: 'private', self_id: 1, user_id: 2, message_id: 1, message: '我喜欢散文' }
    try {
        const outcome = await runtime.gateway.handleRaw('onebot', event)
        assert.equal(outcome.delivery?.ok, true)
        await started.promise
        const person = runtime.runtimeManager.get(outcome.instanceId!)
        const about = socialSpeaker(identityKey(runtime.onebotAdapter!.parseInbound(event)!.identity)).about
        assert.equal((await runtime.gateway.handleRaw('onebot', { ...event, message_id: 2, message: '/newsession' })).status, 'command')
        release.resolve()
        await runtime.runtimeManager.waitForSocial()
        assert.deepEqual(person.social!.view(about, runtime.clock.nowSim()).now, [])
        assert.deepEqual(person.social!.view(about, runtime.clock.nowSim()).model.map(x => x.claim), ['喜欢散文'])
        assert.ok(!JSON.stringify(person.workspace.extensionState(SOCIAL_STATE_KEY)).includes('测试敏感揣测'))
        assert.ok(!JSON.stringify(person.workspace.audit.tail()).includes('测试敏感揣测'))
    } finally { release.resolve(); await runtime.close() }
})

test('a busy group extracts from its bounded transcript and ages out absent speakers', async () => {
    const clock = new ManualClock()
    const started = signal()
    const release = signal()
    const prompts: string[] = []
    const socialExtractor = extractor(async req => {
        prompts.push(req.messages[0]!.content)
        started.resolve()
        await release.promise
        return {}
    })
    const runtime = assembleRuntime({ dbPath: ':memory:', worldId: 'group', social: true, socialExtractor, clock,
        provider: new MockProvider(), thinkProvider: null, onebot: { baseUrl: 'https://onebot.invalid', parse: { groupListen: true } } })
    const tasks: Promise<unknown>[] = []
    const adapter = runtime.onebotAdapter!
    const listener = createGroupListener({ runtime, adapter, options: { contextLines: 4 }, now: () => clock.nowSim(), track: p => tasks.push(p) })
    const hear = (id: number, text: string, mention = false) => listener.hear(adapter.parseInbound({ post_type: 'message',
        message_type: 'group', self_id: 1, user_id: id + 1, group_id: 10, message_id: id,
        message: [...(mention ? [{ type: 'at', data: { qq: '1' } }] : []), { type: 'text', data: { text } }] })!)
    try {
        hear(1, '过期发言')
        clock.advance(150 * 60_000)
        hear(2, '开始抽取', true)
        await started.promise
        assert.ok(!prompts[0]!.includes('过期发言'))
        assert.equal(listener.socialSpeakers('10').length, 1)
        for (let i = 3; i <= 12; i++) hear(i, `新消息(${i})`, true)
        assert.equal(prompts.length, 1)
        release.resolve()
        for (const task of tasks) await task
        assert.equal(prompts.length, 2)
        assert.ok(!prompts[1]!.includes('新消息(8)'))
        assert.ok(prompts[1]!.includes('新消息(9)') && prompts[1]!.includes('新消息(12)'))
    } finally { release.resolve(); await runtime.close() }
})

for (const social of [false, true]) {
    test(`group replies isolate personal memory and the review queue (social=${social})`, async () => {
        for (const memoryReview of ['off', 'model'] as const) {
            const prompts: string[] = []
            const chat = extractor(async req => {
                prompts.push(req.messages.map(m => m.content).join('\n'))
                return { reply: '聊聊吧。', proposals: [], memoryWrites: [{
                    kind: 'user', title: '旁人的爱好', content: '旁人喜欢观星', status: 'fact',
                }] }
            })
            const runtime = assembleRuntime({ dbPath: ':memory:', worldId: 'shared', social,
                socialExtractor: null, provider: chat, memoryReview })
            try {
                const id = runtime.identityService.resolveOrCreate('onebot', 'b').instance.id
                const host = runtime.runtimeManager.get(id)
                await runtime.runtimeManager.send(host, { identityKey: 'b#group:1', text: '早上好',
                    sharedScene: true, groupSocial: { sceneKey: 'group:1', recent: [socialSpeaker('a'), socialSpeaker('b')] } })
                assert.equal(host.workspace.memory.list({ kinds: ['user'] }).length, 0)
                assert.equal(host.memoryReview.list().length, 0)
                await runtime.runtimeManager.send(host, { identityKey: 'b', text: '留个记号' })
                if (memoryReview === 'model') assert.equal(host.memoryReview.list().length, 1)
                else assert.equal(host.workspace.memory.list({ kinds: ['user'] }).length, 1)
                host.workspace.memory.add({ kind: 'user', title: '书签的名字', content: '私下叫它紫杉',
                    origin: 'user_confirmed', status: 'fact', tags: ['cue:书签'] })
                await runtime.runtimeManager.send(host, { identityKey: 'b', text: '书签的名字是什么' })
                assert.ok(prompts.at(-1)!.includes('私下叫它紫杉'))
                await runtime.runtimeManager.send(host, { identityKey: 'b#group:1', text: '书签的名字是什么',
                    sharedScene: true, groupSocial: { sceneKey: 'group:1', recent: [socialSpeaker('b')] } })
                assert.ok(!prompts.at(-1)!.includes('私下叫它紫杉'))
            } finally { await runtime.close() }
        }
    })
}

test('rotating an API session while a private reply is being generated clears the old turn', { timeout: 6000 }, async () => {
    const started = signal()
    const release = signal()
    const chat = extractor(async () => {
        started.resolve()
        await release.promise
        return { reply: '给你留了书签。', proposals: [], memoryWrites: [] }
    })
    const socialExtractor = extractor(async req => ({
        evidence: [{ about: /- id=(\w+)/.exec(req.messages[0]!.content)![1], kind: 'emotion', claim: '旧轮状态',
            direction: 'support', strength: 'tone', sensitive: true }],
    }))
    const runtime = assembleRuntime({ dbPath: ':memory:', worldId: 'rotation', provider: chat, social: true, socialExtractor })
    const handle = createApiServer({ runtime, port: 0, token: 'local-session-test', stIdentityUserId: 'reader', logger: () => {} })
    try {
        const { url } = await handle.listen()
        const post = (path: string, body: object) => fetch(url + path, { method: 'POST', body: JSON.stringify(body),
            headers: { 'content-type': 'application/json', authorization: 'Bearer local-session-test' } })
        const reply = post('/v1/messages', { text: '我把书读完了' })
        await started.promise
        const received = signal()
        handle.server.once('request', req => req.once('end', () => setImmediate(received.resolve)))
        const rotation = post('/v1/sessions', {})
        await received.promise
        release.resolve()
        assert.equal((await reply).status, 200)
        const response = await rotation
        assert.equal(response.status, 200)
        const { instanceId, sessionId } = await response.json() as { instanceId: string; sessionId: string }
        await runtime.runtimeManager.waitForSocial()
        const person = runtime.runtimeManager.get(instanceId)
        const key = 'sillytavern:reader'
        assert.equal(person.sessionIds.get(key), sessionId)
        assert.deepEqual(person.histories.get(key), [])
        assert.deepEqual(person.social!.view(socialSpeaker(key).about, runtime.clock.nowSim()).now, [])
    } finally {
        release.resolve()
        await handle.close()
        await runtime.close()
    }
})
