import assert from 'node:assert/strict'
import { it } from 'node:test'
import { MockTransport, OneBotApiClient } from '../../src/adapters/onebot/api-client.ts'
import { parseOneBotEvent } from '../../src/adapters/onebot/events.ts'
import { readGroupImages } from '../../src/adapters/onebot/vision.ts'
import { createOneBotReportServer } from '../../src/adapters/onebot/report-server.ts'
import { assembleRuntime } from '../../src/api/runtime-factory.ts'
import { DeepSeekProvider } from '../../src/conversation/providers/deepseek.ts'
import { oneBotGroupEvent } from './helpers.ts'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/VWQAAAAASUVORK5CYII='
const CAPTION = '蓝色门牌写着 A17'
const GROUP = 30003

function event(id: number, segments: unknown, group = GROUP) {
    return { ...oneBotGroupEvent({ id, userId: 20002, groupId: group, atSelf: false, text: '' }), message: segments }
}

const mention = { type: 'at', data: { qq: '10001' } }
const photo = { type: 'image', data: { file: 'base64://' + PNG } }
const words = (text: string) => ({ type: 'text', data: { text } })

function holdVision() {
    let resolve!: () => void
    const promise = new Promise<void>(release => { resolve = release })
    return { promise, resolve }
}

async function setup(options: { listen?: boolean; transport?: MockTransport; failVision?: boolean; replyWait?: number; visionGate?: Promise<void> } = {}) {
    const photos: unknown[][] = []
    const replies: string[] = []
    const thoughts: string[] = []
    const provider = new DeepSeekProvider({
        baseUrl: 'http://localhost', model: 'test-vision',
        fetchImpl: async (_url, init) => {
            const { messages } = JSON.parse(String(init?.body))
            const content = messages.at(-1).content
            let text: string
            if (Array.isArray(content)) {
                photos.push(content)
                await options.visionGate
                if (options.failVision) return new Response('unavailable', { status: 503 })
                text = CAPTION
            } else {
                replies.push(JSON.stringify(messages))
                text = JSON.stringify({ reply: '收到啦', proposals: [], memoryWrites: [] })
            }
            return Response.json({ choices: [{ message: { content: text } }] })
        },
    })
    const transport = options.transport ?? new MockTransport()
    const runtime = assembleRuntime({
        dbPath: ':memory:', worldId: 'onebot-vision', provider,
        thinkProvider: {
            name: 'think', model: 'fixture',
            async complete(request) {
                thoughts.push(JSON.stringify(request.messages))
                return { provider: 'think', model: 'fixture', usage: null, latencyMs: 0,
                    text: JSON.stringify({ turn: 'done', decision: 'silent', meantConf: 0.9 }) }
            },
        },
        onebot: { baseUrl: 'http://localhost', transport, parse: { groupListen: options.listen, selfId: 10001 } },
    })
    const report = createOneBotReportServer({
        runtime, port: 0, logger: () => {},
        replyWait: options.replyWait ? { minMs: options.replyWait, maxMs: options.replyWait } : null,
        groupListen: options.listen ? { groups: [String(GROUP)], wait: { minMs: 10_000, maxMs: 10_000 } } : null,
    })
    await report.listen()
    const post = async (message: unknown) => {
        const response = await fetch(report.url + '/onebot/event', { method: 'POST', body: JSON.stringify(message) })
        assert.equal(response.status, 204)
    }
    const close = async () => {
        await report.close()
        runtime.close()
    }
    return { report, transport, post, close, photos, replies, thoughts }
}

it('a direct group photo reaches the vision model once and only its description reaches the reply', async () => {
    const t = await setup()
    try {
        const msg = event(1, [mention, photo, words('门牌写了什么？')])
        await t.post(msg)
        await t.post(msg)
        await t.report.waitIdle()
        assert.equal(t.photos.length, 1)
        assert.ok(JSON.stringify(t.photos[0]).includes('data:image/png;base64,' + PNG))
        assert.match(JSON.stringify(t.photos[0]), /门牌写了什么/)
        assert.equal(t.replies.length, 1)
        assert.match(t.replies[0]!, /蓝色门牌写着 A17/)
        assert.ok(!t.replies[0]!.includes(PNG))
        assert.equal(t.transport.callsTo('send_group_msg').length, 1)
    } finally { await t.close() }
})

it('overheard pictures inform the thinker and a later mention only in the enrolled group', async () => {
    const t = await setup({ listen: true })
    try {
        await t.post(event(2, [photo], GROUP + 1))
        await t.post(event(3, [photo]))
        await t.report.waitIdle()
        await t.report.groupListener!.flushAll()
        assert.equal(t.photos.length, 1)
        assert.match(t.thoughts.join(''), /蓝色门牌写着 A17/)
        assert.equal(t.transport.callsTo('send_group_msg').length, 0)
        await t.post(event(4, [mention, words('刚才的门牌呢？')]))
        await t.report.waitIdle()
        assert.match(t.replies.at(-1)!, /蓝色门牌写着 A17/)
        assert.ok(!JSON.stringify(t.report.groupListener!.transcript(String(GROUP))).includes(PNG))
        await t.post(event(5, [mention, words('聊点什么？')], GROUP + 1))
        await t.report.waitIdle()
        assert.ok(!t.replies.at(-1)!.includes(CAPTION))
    } finally { await t.close() }
})

it('reads a quoted image via get_msg and never reads an image from another group', async () => {
    for (const group of [GROUP, GROUP + 1]) {
        const transport = new MockTransport([{ status: 200, body: { status: 'ok', retcode: 0, data: {
            message_type: 'group', group_id: group, message: [photo],
        } } }])
        const t = await setup({ transport })
        try {
            await t.post(event(6, '[CQ:reply,id=-91][CQ:at,qq=10001]图上写了什么？'))
            await t.report.waitIdle()
            assert.equal(transport.callsTo('get_msg').length, 1)
            assert.equal(t.photos.length, group === GROUP ? 1 : 0)
            assert.equal(t.replies[0]?.includes(CAPTION), group === GROUP)
        } finally { await t.close() }
    }
})

it('keeps an earlier CQ photo in a merged reply and can still answer when vision fails', async () => {
    const t = await setup({ replyWait: 180, failVision: true })
    try {
        await t.post(event(7, '[CQ:at,qq=10001][CQ:image,file=base64://' + PNG + ']'))
        await t.post(event(8, [mention, words('再看看门牌')]))
        await t.report.waitIdle()
        assert.equal(t.photos.length, 1)
        assert.equal(t.replies.length, 1)
        assert.match(t.replies[0]!, /图片.{0,12}(未能|未成功|无法|失败)/)
        assert.match(t.replies[0]!, /再看看门牌/)
        assert.ok(!t.replies[0]!.includes(PNG))
    } finally { await t.close() }
})

it('a slow photo cannot be overtaken by a later text batch or command from the same chat', async () => {
    const gate = holdVision()
    const t = await setup({ replyWait: 20, visionGate: gate.promise })
    try {
        await t.post(event(10, [mention, photo]))
        await new Promise(resolve => setTimeout(resolve, 60))
        await t.post(event(11, [mention, words('第二个问题')]))
        await t.post(event(12, [mention, words('/help')]))
        await new Promise(resolve => setTimeout(resolve, 60))
        assert.equal(t.transport.callsTo('send_group_msg').length, 0)
        gate.resolve()
        await t.report.waitIdle()
        assert.equal(t.transport.callsTo('send_group_msg').length, 3)
        assert.match(t.replies[0]!, /蓝色门牌写着 A17/)
        assert.match(t.replies[1]!, /第二个问题/)
    } finally { gate.resolve(); await t.close() }
})

it('compares a same-group quoted image and an attached image in a single request', async () => {
    const transport = new MockTransport([{ status: 200, body: { status: 'ok', retcode: 0, data: {
        message_type: 'group', group_id: GROUP, message: [photo],
    } } }])
    const t = await setup({ transport })
    try {
        await t.post(event(13, [mention, { type: 'reply', data: { id: 6 } }, photo, words('两张图有什么不同？')]))
        await t.report.waitIdle()
        assert.equal(transport.callsTo('get_msg').length, 1)
        assert.equal(t.photos.length, 1)
        const parts = t.photos[0] as { type: string; text?: string }[]
        assert.equal(parts.filter(part => part.type === 'image_url').length, 2)
        assert.match(parts[0]!.text!, /引用/)
    } finally { await t.close() }
})

it('bounds concurrent image requests while an enrolled group posts pictures in a burst', async () => {
    const gate = holdVision()
    const t = await setup({ listen: true, visionGate: gate.promise })
    try {
        for (let index = 0; index < 7; index++) await t.post(event(20 + index, [photo]))
        assert.ok(t.photos.length > 0 && t.photos.length < 7, String(t.photos.length))
        gate.resolve()
        await t.report.waitIdle()
        assert.equal(t.photos.length, 7)
    } finally { gate.resolve(); await t.close() }
})

it('refreshes an expired CQ link using the gateway file name and sends only downloaded pixels to the model', async () => {
    const first = 'https://gchat.qpic.cn/pic?x=1&y=2'
    const fresh = 'https://multimedia.nt.qq.com.cn/download?rkey=fixture'
    const transport = new MockTransport([{ status: 200, body: { status: 'ok', retcode: 0, data: { url: fresh } } }])
    const client = new OneBotApiClient({ baseUrl: 'http://localhost', transport })
    const message = parseOneBotEvent(event(30, '[CQ:at,qq=10001][CQ:image,file=门牌 照片.png,url=https://gchat.qpic.cn/pic?x=1&amp;y=2]'))!
    const urls: string[] = []
    const observations = await readGroupImages(message, client, {
        name: 'vision', model: 'fixture', acceptsImageInput: true,
        async complete(request) {
            assert.deepEqual(request.messages[0]?.imageDataUrls, ['data:image/png;base64,' + PNG])
            return { text: CAPTION, model: 'fixture', provider: 'vision', latencyMs: 0, usage: null }
        },
    }, async (url, init) => {
        urls.push(String(url))
        assert.equal(init?.redirect, 'error')
        return String(url) === fresh ? new Response(Buffer.from(PNG, 'base64')) : new Response(null, { status: 403 })
    })
    assert.deepEqual(urls, [first, fresh])
    assert.deepEqual(transport.callsTo('get_image')[0]!.body, { file: '门牌 照片.png' })
    assert.match(observations.join(''), /蓝色门牌写着 A17/)
    assert.ok(!observations.join('').includes('rkey'))
})

it('ignores local paths and unapproved hosts and stops an oversized CDN stream before invoking vision', async () => {
    const cdn = 'https://gchat.qpic.cn/oversized'
    const transport = new MockTransport()
    const client = new OneBotApiClient({ baseUrl: 'http://localhost', transport })
    const urls: string[] = []
    const message = parseOneBotEvent(event(31, [mention,
        { type: 'image', data: { file: 'file:///local/photo.png' } },
        { type: 'image', data: { url: 'https://example.org/photo.png' } },
        { type: 'image', data: { url: cdn } },
    ]))!
    let reads = 0
    let cancelled = false
    let calls = 0
    const observations = await readGroupImages(message, client, {
        name: 'vision', model: 'fixture', acceptsImageInput: true,
        async complete() { calls++; throw new Error('unexpected model request') },
    }, async url => {
        urls.push(String(url))
        return new Response(new ReadableStream<Uint8Array>({
            pull(controller) {
                if (++reads === 12) controller.close()
                else controller.enqueue(new Uint8Array(1024 * 1024))
            },
            cancel() { cancelled = true },
        }))
    })
    assert.deepEqual(urls, [cdn])
    assert.equal(transport.requests.length, 0)
    assert.equal(calls, 0)
    assert.ok(cancelled)
    assert.match(observations.join(''), /未能识别/)
})
