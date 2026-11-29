/**
 * OneBot group listening: every group message goes into the group's context, @-mentions are
 * answered with that context, and the thinking loop decides whether to join in on the rest.
 */

import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { assembleRuntime, groupListenFromEnv } from '../../src/api/runtime-factory.ts'
import { MockProvider } from '../../src/conversation/providers/mock.ts'
import type { LLMProvider, LLMRequest, LLMResponse } from '../../src/kernel/types.ts'
import { ManualClock } from '../../src/kernel/util/clock.ts'
import { OneBotAdapter } from '../../src/adapters/onebot/adapter.ts'
import type { OneBotApiClient } from '../../src/adapters/onebot/api-client.ts'
import { anonymizeUserId, parseOneBotEvent } from '../../src/adapters/onebot/events.ts'
import type { GroupListenOptions } from '../../src/adapters/onebot/group-listener.ts'
import { createOneBotReportServer } from '../../src/adapters/onebot/report-server.ts'
import { cleanupDirs, freshDir, oneBotGroupEvent } from './helpers.ts'

after(() => cleanupDirs())

const GROUP = 30003

function groupClient() {
  const sent: Array<{ groupId: string; text: string }> = []
  const client = {
    async sendPrivate() { throw new Error('unused') },
    async sendGroup(opts: { groupId: string; text: string }) {
      sent.push({ groupId: opts.groupId, text: opts.text })
      return { status: 'ok', retcode: 0, data: { message_id: 500 + sent.length }, httpStatus: 200 }
    },
    describe: () => 'fake',
  } as unknown as OneBotApiClient
  return { client, sent }
}

/** Thinker double: answers every thinking call with `decision`, records the prompts. */
function fakeThinker(decision: () => string, turn = 'done') {
  const prompts: string[] = []
  const provider: LLMProvider = {
    name: 'fake-thinker',
    model: 'fake-thinker',
    async complete(request: LLMRequest): Promise<LLMResponse> {
      prompts.push(`${request.system}\n${request.messages.map((m) => m.content).join('\n')}`)
      const text = JSON.stringify({ heard: 'x', meant: 'x', meantConf: 0.9, turn, decision: decision(), emotion: 'neutral', reason: '有依据' })
      return { text, provider: 'fake-thinker', model: 'fake-thinker', usage: null, latencyMs: 1 }
    },
  }
  return { provider, prompts }
}

function setup(opts: { decision?: () => string; listen?: GroupListenOptions; thinker?: LLMProvider | null; turn?: string } = {}) {
  const chatRequests: string[] = []
  const mock = new MockProvider({ mode: 'in-character' })
  const chat: LLMProvider = {
    name: mock.name,
    model: mock.model,
    async complete(request: LLMRequest): Promise<LLMResponse> {
      chatRequests.push(JSON.stringify(request))
      return mock.complete(request)
    },
  }
  const thinker = fakeThinker(opts.decision ?? (() => 'reply'), opts.turn)
  const { client, sent } = groupClient()
  const parse = { selfId: 10001, groupListen: true }
  const runtime = assembleRuntime({
    dbPath: join(freshDir(), 'onebot-group-listen.db'),
    worldId: 'world_onebot_group_listen',
    provider: chat,
    thinkProvider: opts.thinker === undefined ? thinker.provider : opts.thinker,
    clock: new ManualClock(0),
    onebot: { baseUrl: 'http://127.0.0.1:1', parse },
  })
  runtime.gateway.registerAdapter(new OneBotAdapter({ client, parse }))
  Object.assign(runtime, { onebotAdapter: runtime.gateway.adapter('onebot') })
  const report = createOneBotReportServer({
    runtime, port: 0, logger: () => {}, replyWait: null,
    groupListen: { wait: { minMs: 40, maxMs: 40 }, cooldownMs: 0, speakThreshold: 0, ...opts.listen },
  })
  const post = (id: number, userId: number, text: string, atSelf = false, groupId = GROUP) =>
    fetch(`${report.url}/onebot/event`, {
      method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify(oneBotGroupEvent({ id, userId, groupId, text, atSelf })),
    })
  const settle = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 120))
    await report.waitIdle()
  }
  return { runtime, report, post, settle, sent, chatRequests, thinkPrompts: thinker.prompts }
}

describe('OneBot · group listen parsing', () => {
  it('keeps un-@ group messages, flagged, only when listening', () => {
    const event = oneBotGroupEvent({ id: 1, userId: 20002, groupId: GROUP, text: '今天吃什么', atSelf: false })
    assert.equal(parseOneBotEvent(event, { selfId: 10001 }), null)
    const heard = parseOneBotEvent(event, { selfId: 10001, groupListen: true })
    assert.equal(heard?.raw.mentioned, false)
    const at = parseOneBotEvent(oneBotGroupEvent({ id: 2, userId: 20002, groupId: GROUP, text: '在吗', atSelf: true }), { selfId: 10001, groupListen: true })
    assert.equal(at?.raw.mentioned, true)
  })

  it('un-@ commands stay off when group commands are disabled', () => {
    const event = oneBotGroupEvent({ id: 3, userId: 20002, groupId: GROUP, text: '/help', atSelf: false })
    assert.equal(parseOneBotEvent(event, { selfId: 10001, groupListen: true, allowGroupCommands: false }), null)
    assert.ok(parseOneBotEvent(event, { selfId: 10001, groupListen: true }))
  })

  it('reads ONEBOT_GROUP_* from the environment', () => {
    assert.equal(groupListenFromEnv({}), null)
    const cfg = groupListenFromEnv({ ONEBOT_GROUP_LISTEN: 'true', ONEBOT_GROUP_LISTEN_IDS: '1, 2', ONEBOT_GROUP_COOLDOWN_MS: '5000',
      ONEBOT_GROUP_SPEAK_THRESHOLD: '0.8', ONEBOT_GROUP_NAMES: '鲸鲸,小鲸' })
    assert.deepEqual(cfg?.groups, ['1', '2'])
    assert.equal(cfg?.cooldownMs, 5000)
    assert.equal(cfg?.speakThreshold, 0.8)
    assert.equal(cfg?.maxPerHour, 12)
    assert.deepEqual(cfg?.names, ['鲸鲸', '小鲸'])
  })
})

describe('OneBot · group listening', () => {
  it('silent decision: hears everything, sends nothing, writes no one-person memory', async () => {
    const t = setup({ decision: () => 'silent' })
    await t.report.listen()
    try {
      await t.post(1, 20002, '周末去爬山吗')
      await t.post(2, 20003, '去哪座')
      await t.settle()
      assert.equal(t.sent.length, 0)
      assert.equal(t.chatRequests.length, 0, 'no reply model call')
      assert.equal(t.thinkPrompts.length, 1, 'one thinking pass for the merged batch')
      assert.match(t.thinkPrompts[0]!, /群友\w{4}：周末去爬山吗/)
      assert.match(t.thinkPrompts[0]!, /QQ 群里旁听/)
      const lines = t.report.groupListener!.transcript(String(GROUP))
      assert.deepEqual(lines.map((l) => l.text), ['周末去爬山吗', '去哪座'])
      // The last speaker's instance did not record the other person's line as heard.
      const instanceId = t.runtime.identityService.instanceFor('onebot', anonymizeUserId('20003'))
      assert.ok(instanceId, 'the thinking pass ran on the last speaker')
      const heard = t.runtime.runtimeManager.get(instanceId).workspace.observation.latest(50)
      assert.ok(!JSON.stringify(heard).includes('周末去爬山吗'))
    } finally {
      await t.report.close()
      t.runtime.close()
    }
  })

  it('speaks when the thinker wants to, with the transcript as data; the reply joins the transcript', async () => {
    const t = setup({ decision: () => 'reply' })
    await t.report.listen()
    try {
      await t.post(1, 20002, '有人看过那本被水泡过的书吗')
      await t.post(2, 20003, '没看过，讲什么的')
      await t.settle()
      assert.equal(t.sent.length, 1)
      assert.equal(t.sent[0]!.groupId, String(GROUP))
      assert.equal(t.chatRequests.length, 1)
      const request = t.chatRequests[0]!
      assert.match(request, /群聊最近的消息/)
      assert.match(request, /有人看过那本被水泡过的书吗/, 'the other speaker is in the scene data')
      assert.match(request, /主动接话/)
      const lines = t.report.groupListener!.transcript(String(GROUP))
      assert.equal(lines.at(-1)?.self, true)
    } finally {
      await t.report.close()
      t.runtime.close()
    }
  })

  it('cooldown and hourly cap keep her quiet without a thinking call', async () => {
    const t = setup({ decision: () => 'reply', listen: { wait: { minMs: 30, maxMs: 30 }, cooldownMs: 60_000, speakThreshold: 0 } })
    await t.report.listen()
    try {
      await t.post(1, 20002, '第一句')
      await t.settle()
      assert.equal(t.sent.length, 1)
      await t.post(2, 20002, '第二句')
      await t.settle()
      assert.equal(t.sent.length, 1, 'cooldown')
      assert.equal(t.thinkPrompts.length, 1, 'no thinking during cooldown')
    } finally {
      await t.report.close()
      t.runtime.close()
    }
    const capped = setup({ decision: () => 'reply', listen: { wait: { minMs: 30, maxMs: 30 }, cooldownMs: 0, maxPerHour: 1, speakThreshold: 0 } })
    await capped.report.listen()
    try {
      await capped.post(1, 20002, '一')
      await capped.settle()
      await capped.post(2, 20002, '二')
      await capped.settle()
      assert.equal(capped.sent.length, 1, 'hourly cap')
    } finally {
      await capped.report.close()
      capped.runtime.close()
    }
  })

  it('a failed thinker stays silent for overheard talk', async () => {
    const broken: LLMProvider = {
      name: 'broken', model: 'broken',
      async complete(): Promise<LLMResponse> { throw new Error('down') },
    }
    const t = setup({ thinker: broken })
    await t.report.listen()
    try {
      await t.post(1, 20002, '随便聊聊')
      await t.settle()
      assert.equal(t.sent.length, 0)
    } finally {
      await t.report.close()
      t.runtime.close()
    }
  })

  it('@-mention is answered at once with the transcript, and drops the pending overheard pass', async () => {
    const t = setup({ decision: () => 'reply', listen: { wait: { minMs: 400, maxMs: 400 }, cooldownMs: 0, speakThreshold: 0 } })
    await t.report.listen()
    try {
      await t.post(1, 20003, '我昨天把伞落在车上了')
      await t.post(2, 20002, '你觉得呢', true)
      await new Promise((resolve) => setTimeout(resolve, 600))
      await t.report.waitIdle()
      assert.equal(t.sent.length, 1, 'only the direct reply')
      assert.equal(t.thinkPrompts.length, 0, 'the overheard pass was dropped')
      assert.match(t.chatRequests[0]!, /我昨天把伞落在车上了/)
    } finally {
      await t.report.close()
      t.runtime.close()
    }
  })

  it('groups outside the allowlist keep the @-only behavior', async () => {
    const t = setup({ decision: () => 'reply', listen: { groups: ['99999'], wait: { minMs: 30, maxMs: 30 }, cooldownMs: 0, speakThreshold: 0 } })
    await t.report.listen()
    try {
      await t.post(1, 20002, '没人 @ 我')
      await t.settle()
      assert.equal(t.sent.length, 0)
      assert.equal(t.thinkPrompts.length, 0)
      assert.equal(t.report.groupListener!.transcript(String(GROUP)).length, 0)
      await t.post(2, 20002, '这次 @ 了', true)
      await t.settle()
      assert.equal(t.sent.length, 1)
    } finally {
      await t.report.close()
      t.runtime.close()
    }
  })

  it('without a thinking model it only keeps context', async () => {
    const t = setup({ thinker: null })
    await t.report.listen()
    try {
      await t.post(1, 20002, '有人吗')
      await t.settle()
      assert.equal(t.sent.length, 0)
      assert.equal(t.report.groupListener!.transcript(String(GROUP)).length, 1)
    } finally {
      await t.report.close()
      t.runtime.close()
    }
  })
})
