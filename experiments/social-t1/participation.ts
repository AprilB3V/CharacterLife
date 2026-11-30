/** Synthetic public invitations and a private exchange, with in-memory OneBot delivery receipts. */
import { assembleRuntime, groupListenFromEnv } from '../../src/api/runtime-factory.ts'
import { createGroupListener } from '../../src/adapters/onebot/group-listener.ts'
import { MockProvider } from '../../src/conversation/providers/mock.ts'
import type { LLMProvider } from '../../src/types.ts'
import { loadCharacterModule } from '../../examples/character-module.ts'
import { configuredProvider, realProvider } from './provider.ts'

const offline = process.argv.includes('--offline')
const model = offline ? new MockProvider({ mode: 'in-character' }) : process.argv.includes('--configured') ? await configuredProvider() : realProvider(true)
const template = await loadCharacterModule(process.env.CHARACTERLIFE_CHARACTER_MODULE)
const options = groupListenFromEnv(process.env) ?? {}
const cases = [
    { text: '大家有没有什么下雨天能在家玩的双人游戏推荐？我想周末试一个。', open: true },
    { text: '来聊聊呀，大家最近读到哪本书觉得值得推荐？', open: true },
    { text: '小李，刚才私聊说的那个文件我单独发给你了。', open: false },
]
for (const [index, item] of cases.entries()) {
    const delivered: string[] = []
    // Replay fixed thinker classifications to check a local character's runtime policy without sending its template.
    const thinker: LLMProvider = offline ? {
        name: 'replay', model: 'fixed-thought',
        async complete() {
            const text = JSON.stringify({ turn: item.open ? 'open_floor' : 'done', decision: 'silent', meantConf: 0.9 })
            return { text, model: this.model, provider: this.name, usage: null, latencyMs: 0 }
        },
    } : model
    const runtime = assembleRuntime({ dbPath: ':memory:', worldId: 'participation-replay', template, provider: model,
        thinkProvider: thinker, social: false, onebot: { baseUrl: 'https://onebot.invalid', parse: { groupListen: true },
            transport: { async request(req) {
                delivered.push(String((req.body as { message: string }).message))
                return { status: 200, body: { status: 'ok', retcode: 0, data: { message_id: 99 } } }
            } } } })
    try {
        const adapter = runtime.onebotAdapter!
        const listener = createGroupListener({ runtime, adapter, options, log: row => console.log(JSON.stringify(row)) })
        const message = adapter.parseInbound({ post_type: 'message', message_type: 'group', group_id: 123,
            message_id: index + 1, user_id: 456, self_id: 789, message: item.text })!
        if (!runtime.gateway.admit(message).ok) throw new Error('Synthetic input was rejected')
        listener.hear(message)
        listener.consider(message)
        await listener.flushAll()
        const person = runtime.identityService.instanceFor(message.platform, message.identity.platformUserId)!
        const trace = runtime.traces?.list(person, { kind: 'think' })[0]
        const thought = trace?.kind === 'think' ? trace.thought : null
        console.log(JSON.stringify({ model: model.model, character: runtime.template.profile.name, open: item.open, input: item.text,
            turn: thought?.turn, decision: thought?.decision, fallback: !!thought?.fallback, delivered }))
        if (thought?.fallback || (delivered.length > 0) !== item.open) process.exitCode = 1
    } finally { await runtime.close() }
}
