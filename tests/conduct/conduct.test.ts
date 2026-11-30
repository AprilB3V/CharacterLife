import assert from 'node:assert/strict'
import { after, it } from 'node:test'
import { BUDGET_GUIDANCE, CONDUCT_RULE, ConductGroups, decideConduct } from '../../src/kernel/conduct/index.ts'
import { anonymizeUserId, encodeReplyTarget } from '../../src/adapters/onebot/events.ts'
import { createOneBotReportServer } from '../../src/adapters/onebot/report-server.ts'
import { OneBotApiClient, MockTransport } from '../../src/adapters/onebot/api-client.ts'
import { OneBotAdapter } from '../../src/adapters/onebot/adapter.ts'
import { MockProvider } from '../../src/conversation/providers/mock.ts'
import type { LLMRequest } from '../../src/kernel/types.ts'
import { cleanupDirs, makeOneBotRig, oneBotGroupEvent, oneBotPrivateEvent } from '../adapters/helpers.ts'

after(cleanupDirs)

const GROUP = 30001
const OWNER = 20001
const MENTION = { mentionedSelf: true, quotedSelf: false, namedSelf: false, mentionAll: false }
const groupEvent = (id: number, text: string, atSelf = true, userId = OWNER, groupId = GROUP) =>
    oneBotGroupEvent({ id, text, atSelf, userId, groupId })
const privateEvent = (id: number, text: string) => oneBotPrivateEvent({ id, text, userId: OWNER })

async function postOneBot(url: string, event: unknown): Promise<void> {
    const response = await fetch(url + '/onebot/event', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event),
    })
    assert.equal(response.status, 204)
}

class RecordingProvider extends MockProvider {
    requests: LLMRequest[] = []

    override async complete(request: LLMRequest) {
        this.requests.push(request)
        return super.complete(request)
    }
}

it('chooses a trusted length hint and keeps public addressing separate from @all', () => {
    const input = { scene: 'c2c' as const, text: '嗯。', messageId: 'msg', command: false }
    assert.equal(decideConduct(input).responseBudget, 'brief')
    assert.equal(decideConduct({ ...input, text: '你能一步一步讲清楚吗' }).responseBudget, 'extended')
    assert.equal(decideConduct({ ...input, text: '不要详细解释，请用一句话总结' }).responseBudget, 'brief')
    assert.equal(decideConduct({ ...input, text: '别只用一句话回答，请详细解释' }).responseBudget, 'extended')
    assert.equal(decideConduct({ ...input, text: '你觉得这本书怎么样' }).responseBudget, 'normal')
    const addressing = { ...MENTION, mentionedSelf: false, mentionAll: true }
    assert.deepEqual(decideConduct({ ...input, scene: 'group', addressing }).reasonCodes, ['MENTION_ALL'])
    const quoted = decideConduct({ ...input, scene: 'group', addressing: { ...addressing, quotedSelf: true }, replyToMessageId: 'previous' })
    assert.equal(quoted.target, 'msg')
    assert.deepEqual(quoted.evidenceRefs, ['msg', 'previous'])
})

it('bounds sender runs and group windows, separates people and groups, and admits new information', () => {
    const groups = new ConductGroups()
    const send = (group: string, sender: string, text: string, now = 0) => groups.decide({
        scene: 'group', messageId: 'msg', text, addressing: MENTION, command: false,
    }, group, sender, now)
    assert.equal(send('g', 'a', '收到！').action, 'reply')
    assert.equal(send('g', 'b', '收到！').action, 'reply')
    assert.equal(send('g', 'a', '收到!!').action, 'reply')
    assert.deepEqual(send('g', 'a', '收到！！').reasonCodes, ['REPEATED_ADDRESS'])
    assert.equal(send('other', 'a', '收到').action, 'reply')
    assert.equal(send('g', 'a', '收到 3 件').action, 'reply')
    assert.equal(send('g', 'a', '收到 17 件').action, 'reply')
    assert.equal(send('g', 'b', '收到', CONDUCT_RULE.repeatWindowMs).action, 'reply')

    const later = CONDUCT_RULE.repeatWindowMs
    send('old-group', 'a', '收到', later)
    send('old-group', 'a', '收到', later)
    assert.equal(send('old-group', 'a', '收到', later).action, 'ignore')
    for (let i = 0; i < CONDUCT_RULE.maxGroups; i++) send(String(i), 'a', '收到', later)
    assert.equal(send('old-group', 'a', '收到', later).action, 'reply')
    send('old-group', 'a', '收到', later)
    for (let i = 0; i < CONDUCT_RULE.maxSendersPerGroup; i++) send('old-group', String(i), '新问题', later)
    assert.equal(send('old-group', 'a', '收到', later + CONDUCT_RULE.groupWindowMs).action, 'reply')
})

it('recognizes direct uses of the configured name and filters unknown quotes, @all and disabled group commands', t => {
    const rig = makeOneBotRig({ conduct: true, parse: { groupMentionOnly: false, allowGroupCommands: false } })
    t.after(() => rig.runtime.close())
    const name = rig.runtime.template.profile.name
    const parse = (message: unknown, groupId = GROUP) => rig.adapter.parseInbound({ ...groupEvent(11, '', false, OWNER, groupId), message })
    assert.equal(parse(name + '你觉得呢')?.addressing?.namedSelf, true)
    assert.equal(parse(name + '，请介绍一下自己。')?.addressing?.namedSelf, true)
    assert.equal(parse(name + '，讲个笑话吧。')?.addressing?.namedSelf, true)
    assert.equal(parse('你觉得呢，' + name + '？')?.addressing?.namedSelf, true)
    assert.equal(parse('我刚见过' + name), null)
    assert.equal(parse(name + '今天没来'), null)
    assert.equal(parse(name + '觉得这本书太贵了。'), null)
    assert.equal(parse('今天来的有小林、' + name + '。'), null)
    assert.equal(parse('今天来的有小林，' + name + '。'), null)
    assert.equal(parse('[CQ:at,qq=20003]' + name + '你知道吗'), null)
    assert.equal(parse('[CQ:at,qq=all]大家晚上好'), null)
    assert.equal(parse('[CQ:reply,id=42]真的？'), null)
    assert.equal(parse([{ type: 'reply', data: { id: '42', qq: 10001 } }, { type: 'text', data: { text: '真的？' } }]), null)
    assert.equal(parse('[CQ:at,qq=all][CQ:at,qq=10001]问你')?.addressing?.mentionAll, true)
    assert.equal(parse('/help'), null)
    assert.equal(parse('[CQ:at,qq=10001]/help')?.addressing?.mentionedSelf, true)
})

it('quotes the correct inbound ID per bubble and remembers only successful sends in the same group', async () => {
    const transport = new MockTransport([
        { status: 200, body: { status: 'ok', retcode: 0, data: { message_id: 71 } } },
        { status: 200, body: { status: 'ok', retcode: 0, data: { message_id: 72 } } },
        { status: 500, body: { status: 'failed', retcode: -1, data: { message_id: 73 } } },
        { status: 503, body: { status: 'ok', retcode: 0, data: { message_id: 74 } } },
    ])
    const client = new OneBotApiClient({ transport, baseUrl: 'http://offline' })
    const adapter = new OneBotAdapter({ client, conductName: '鲸鲸', splitReplies: true, typingMsPerChar: 0 })
    const message = {
        platform: 'onebot', identity: { platform: 'onebot', platformUserId: 'user' },
        scene: 'group' as const, sceneId: String(GROUP), replyTarget: encodeReplyTarget({ scene: 'group', target: String(GROUP) }),
        replyToMessageId: '11', proactive: false, text: '第一句\n字面文本[CQ:at,qq=all]',
    }
    assert.equal((await adapter.send(message)).ok, true)
    assert.equal((await adapter.send({ ...message, text: '失败的消息' })).ok, false)
    assert.equal((await adapter.send({ ...message, text: '网关不可用' })).ok, false)
    for (const [i, text] of ['第一句', '字面文本[CQ:at,qq=all]'].entries()) {
        assert.deepEqual(transport.requests[i]!.body, {
            group_id: GROUP, message: [{ type: 'reply', data: { id: '11' } }, { type: 'text', data: { text } }],
        })
    }
    const parse = (body: unknown, groupId = GROUP) => adapter.parseInbound({ ...groupEvent(12, '', false, OWNER, groupId), message: body })
    assert.equal(parse('[CQ:reply,id=71]真的假的')?.addressing?.quotedSelf, true)
    assert.equal(parse([{ type: 'reply', data: { id: 72 } }])?.replyToMessageId, '72')
    assert.equal(parse('[CQ:reply,id=73]真的假的'), null)
    assert.equal(parse('[CQ:reply,id=74]真的假的'), null)
    assert.equal(parse('[CQ:reply,id=71]真的假的', GROUP + 1), null)
})

it('reserves group capacity before concurrent model calls and audits silence only for existing instances', async t => {
    const provider = new RecordingProvider()
    const count = CONDUCT_RULE.maxGroupReplies
    const FIRST_RECEIPT = 700
    const transport = new MockTransport(Array.from({ length: count }, (_, i) => ({
        status: 200, body: { status: 'ok', retcode: 0, data: { message_id: FIRST_RECEIPT + i } },
    })))
    const { runtime, clock } = makeOneBotRig({ conduct: true, provider, transport })
    t.after(() => runtime.close())
    const send = (raw: unknown) => runtime.gateway.handleRaw('onebot', raw)
    const outcomes = await Promise.all(Array.from({ length: count + 1 }, (_, i) =>
        send(groupEvent(100 + i, '请帮我估个价', true, OWNER + i))))
    assert.equal(outcomes.filter(outcome => outcome.status === 'replied').length, count)
    assert.equal(provider.requests.length, count)
    assert.equal(transport.requests.length, count)
    const targets = transport.requests.map(call => (call.body as { message: { data: { id: string } }[] }).message[0]!.data.id)
    for (const outcome of outcomes.filter(item => item.status === 'replied')) {
        const requestIndex = Number(outcome.delivery!.platformMessageId) - FIRST_RECEIPT
        assert.equal(targets[requestIndex], outcome.platformMessageId)
    }
    const denied = outcomes[count]!
    assert.equal(denied.reason, 'GROUP_REPLY_WINDOW')
    assert.equal(denied.status, 'ignored')
    assert.equal(denied.instanceId, null)
    assert.equal(runtime.platformStore.getBinding('onebot', anonymizeUserId(String(OWNER + count))), null)
    const known = await send(groupEvent(200, '内容不应进入审计'))
    assert.equal(known.status, 'ignored')
    assert.equal(known.instanceId, outcomes[0]!.instanceId)
    assert.equal(known.sessionId, null)
    assert.equal(known.usage, null)
    assert.equal((await send(groupEvent(200, '内容不应进入审计'))).status, 'duplicate')
    const ws = runtime.runtimeManager.get(known.instanceId!).workspace
    const audits = ws.audit.filter('decision').filter(e => e.actor === 'conduct')
    assert.equal(audits.length, 2)
    assert.deepEqual(audits[1]!.data.reasonCodes, ['GROUP_REPLY_WINDOW'])
    assert.deepEqual(audits[1]!.data.evidenceRefs, ['200'])
    assert.equal(typeof audits[1]!.data.ruleHash, 'string')
    assert.ok(!JSON.stringify(audits).includes('内容不应进入审计'))
    const stored = runtime.db.db.prepare('SELECT status FROM processed_messages WHERE platform = ? AND platform_message_id = ?').get('onebot', '200')
    assert.equal(stored?.status, 'ignored')
    assert.equal((await send(groupEvent(201, '/quiet on', false))).status, 'command')
    assert.equal((await send(groupEvent(202, '/unknown', false))).status, 'ignored')
    assert.equal(provider.requests.length, count)
    clock.advance(CONDUCT_RULE.groupWindowMs)
    assert.equal((await send(groupEvent(203, '请帮我估个价', true, OWNER + count))).status, 'replied')
})

it('reuses the registered rule after restart and passes fixed budget guidance into the ordinary reply call', async t => {
    const provider = new RecordingProvider()
    const first = makeOneBotRig({ conduct: true, provider })
    const initial = await first.runtime.gateway.handleRaw('onebot', privateEvent(1, '嗯'))
    first.runtime.close()
    const { runtime, transport } = makeOneBotRig({ conduct: true, provider, dbPath: first.dbPath })
    t.after(() => runtime.close())
    const next = await runtime.gateway.handleRaw('onebot', privateEvent(2, '请一步一步讲讲怎么修'))
    assert.equal(next.instanceId, initial.instanceId)
    assert.equal(provider.requests.length, 2)
    assert.ok(provider.requests[0]!.system.includes(BUDGET_GUIDANCE.brief))
    assert.ok(provider.requests[1]!.system.includes(BUDGET_GUIDANCE.extended))
    assert.equal(typeof (transport.lastRequest()!.body as { message: unknown }).message, 'string')
    const ledger = runtime.runtimeManager.get(next.instanceId!).workspace.integrity!.ledger
    const rules = ledger.records({ kind: 'rule_registered' }).filter(record => record.actor === 'conduct')
    const decisions = ledger.records({ kind: 'audit.decision' }).filter(record => record.actor === 'conduct')
    assert.equal(rules.length, 1)
    assert.equal(decisions.length, 2)
    const rule = ledger.content(rules[0]!.seq) as { ruleHash: string; name: string }
    assert.equal(rule.name, 'conduct.v1')
    for (const item of decisions) {
        assert.ok(item.seq > rules[0]!.seq)
        assert.equal((ledger.content(item.seq) as { data: { ruleHash: string } }).data.ruleHash, rule.ruleHash)
    }
    assert.ok(ledger.verify().ok)
})

it('keeps the old parse, send body and ledger when disabled', async t => {
    const { runtime, adapter, transport } = makeOneBotRig({ conduct: false })
    t.after(() => runtime.close())
    assert.equal(adapter.parseInbound(groupEvent(1, runtime.template.profile.name + '你在吗', false)), null)
    assert.equal(adapter.parseInbound(groupEvent(2, '开门吗'))?.addressing, undefined)
    const outcome = await runtime.gateway.handleRaw('onebot', groupEvent(2, '开门吗'))
    assert.deepEqual(transport.lastRequest()!.body, { group_id: GROUP, message: outcome.reply, auto_escape: true })
    const ledger = runtime.runtimeManager.get(outcome.instanceId!).workspace.integrity!.ledger
    assert.equal(ledger.records().some(record => record.actor === 'conduct'), false)
})

it('P01 via HTTP merges three private messages into one Conduct decision and one model turn', async () => {
    const provider = new RecordingProvider()
    const { runtime, transport } = makeOneBotRig({ conduct: true, provider })
    const report = createOneBotReportServer({ runtime, port: 0, replyWait: { minMs: 450, maxMs: 450 }, logger: () => {} })
    await report.listen()
    try {
        const lines = ['在吗', '问你个事', '上次说的那家店叫什么来着']
        for (const [i, line] of lines.entries()) await postOneBot(report.url!, privateEvent(i + 1, line))
        assert.ok(await report.waitIdle())
        assert.equal(provider.requests.length, 1)
        assert.equal(provider.requests[0]!.meta?.userText, lines.join('\n'))
        assert.equal(transport.callsTo('send_private_msg').length, 1)
        const id = runtime.platformStore.getBinding('onebot', anonymizeUserId(String(OWNER)))!.instanceId
        const decisions = runtime.runtimeManager.get(id).workspace.audit.filter('decision').filter(e => e.actor === 'conduct')
        assert.equal(decisions.length, 1)
        assert.deepEqual(decisions[0]!.data.evidenceRefs, ['1', '2', '3'])
        for (const [i, line] of lines.entries()) assert.equal((await runtime.gateway.handleRaw('onebot', privateEvent(i + 1, line))).status, 'duplicate')
    } finally {
        await report.close()
        runtime.close()
    }
})

it('uses the same repeat limit for single and merged group addresses at the HTTP entry', async () => {
    const provider = new RecordingProvider()
    const { runtime, transport } = makeOneBotRig({ conduct: true, provider })
    const report = createOneBotReportServer({ runtime, port: 0, replyWait: { minMs: 300, maxMs: 300 }, logger: () => {} })
    await report.listen()
    try {
        await postOneBot(report.url!, groupEvent(11, '在吗'))
        await report.waitIdle()
        await postOneBot(report.url!, groupEvent(12, '在吗！'))
        await postOneBot(report.url!, groupEvent(13, '在吗'))
        await report.waitIdle()
        await postOneBot(report.url!, groupEvent(14, '在吗'))
        await report.waitIdle()
        assert.equal(provider.requests.length, 2)
        assert.ok(provider.requests[1]!.system.includes(BUDGET_GUIDANCE.brief))
        assert.equal(provider.requests[1]!.meta?.userText, '在吗！\n在吗')
        const replies = transport.callsTo('send_group_msg').map(call => (call.body as { message: { data: { id: string } }[] }).message[0]!.data.id)
        assert.deepEqual(replies, ['11', '13'])

        const receipt = runtime.onebotAdapter!.lastResult!.platformMessageId!
        const quote = (id: string) => ({ type: 'reply', data: { id } })
        const asked = groupEvent(15, '这个能修吗', false)
        await postOneBot(report.url!, { ...asked, message: [quote(receipt), ...asked.message as unknown[]] })
        const followup = groupEvent(16, '那修多久')
        await postOneBot(report.url!, { ...followup, message: [quote('unverified'), ...followup.message as unknown[]] })
        await report.waitIdle()
        const id = runtime.platformStore.getBinding('onebot', anonymizeUserId(String(OWNER)))!.instanceId
        const last = runtime.runtimeManager.get(id).workspace.audit.filter('decision').findLast(e => e.actor === 'conduct')!
        assert.deepEqual(last.data.evidenceRefs, ['15', receipt, '16'])
        assert.deepEqual(last.data.reasonCodes, ['MENTIONED_SELF', 'QUOTED_SELF'])
        assert.equal(last.data.target, '16')
    } finally {
        await report.close()
        runtime.close()
    }
})
