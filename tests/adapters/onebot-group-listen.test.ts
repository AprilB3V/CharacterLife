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
import { createGroupInterests, parseInterestWeights } from '../../src/adapters/onebot/group-interests.ts'
import { socialSpeaker } from '../../src/runtime/instance-runtime.ts'
import { SOCIAL_STATE_KEY } from '../../src/kernel/social/index.ts'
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
function fakeThinker(decision: () => string, turn = 'done', interestId?: number) {
  const prompts: string[] = []
  const provider: LLMProvider = {
    name: 'fake-thinker',
    model: 'fake-thinker',
    async complete(request: LLMRequest): Promise<LLMResponse> {
      prompts.push(`${request.system}\n${request.messages.map((m) => m.content).join('\n')}`)
      const text = JSON.stringify({ heard: 'x', meant: 'x', meantConf: 0.9, turn, decision: decision(), interestId, emotion: 'neutral', reason: '有依据' })
      return { text, provider: 'fake-thinker', model: 'fake-thinker', usage: null, latencyMs: 1 }
    },
  }
  return { provider, prompts }
}

function setup(opts: { decision?: () => string; listen?: GroupListenOptions; thinker?: LLMProvider | null; turn?: string;
    interestId?: number; dbPath?: string; failChat?: boolean; social?: boolean; socialExtractor?: LLMProvider; conduct?: boolean } = {}) {
  const chatRequests: string[] = []
  const mock = new MockProvider({ mode: 'in-character' })
  const chat: LLMProvider = {
    name: mock.name,
    model: mock.model,
    async complete(request: LLMRequest): Promise<LLMResponse> {
      chatRequests.push(JSON.stringify(request))
      if (opts.failChat) throw new Error('test provider unavailable')
      return mock.complete(request)
    },
  }
  const thinker = fakeThinker(opts.decision ?? (() => 'reply'), opts.turn, opts.interestId)
  const { client, sent } = groupClient()
  const parse = { selfId: 10001, groupListen: true, captureNickname: opts.social === true }
  const runtime = assembleRuntime({
    dbPath: opts.dbPath ?? join(freshDir(), 'onebot-group-listen.db'),
    worldId: 'world_onebot_group_listen',
    provider: chat,
    social: opts.social ?? false, socialExtractor: opts.socialExtractor,
    thinkProvider: opts.thinker === undefined ? thinker.provider : opts.thinker,
    clock: new ManualClock(0),
    onebot: { baseUrl: 'http://127.0.0.1:1', parse },
    ...(opts.conduct ? { conduct: true } : {}),
  })
  runtime.gateway.registerAdapter(new OneBotAdapter({ client, parse, ...(opts.conduct ? { conductName: runtime.template.profile.name } : {}) }))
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
    it('samples admitted speakers once across silence and @, isolates group and private state, and restores it', async () => {
        const dbPath = join(freshDir(), 'group-social.db')
        const a = socialSpeaker('onebot:' + anonymizeUserId('20002')).about
        const b = socialSpeaker('onebot:' + anonymizeUserId('20003')).about
        const calls: string[] = []
        const extractor: LLMProvider = {
            name: 'extract', model: 'fixture',
            async complete(request) {
                calls.push(request.messages[0]!.content)
                const text = JSON.stringify({ evidence: [
                    { about: a, kind: 'preference', claim: '喜欢观星', direction: 'support', strength: 'stated', quote: '喜欢看星星' },
                    { about: b, kind: 'preference', claim: '喜欢陶艺', direction: 'support', strength: 'stated', quote: '喜欢捏陶泥' },
                    { about: b, kind: 'preference', claim: '喜欢观星', direction: 'support', strength: 'stated', quote: '喜欢看星星' },
                ] })
                return { text, provider: this.name, model: this.model, usage: null, latencyMs: 0 }
            },
        }
        const options = { dbPath, social: true, socialExtractor: extractor, decision: () => 'silent' }
        const t = setup(options)
        const scope = `onebot:group:${GROUP}`
        await t.report.listen()
        try {
            await t.post(100, 20002, '我喜欢看星星')
            await t.post(100, 20002, '我喜欢看星星')
            await t.post(101, 20003, '我喜欢捏陶泥')
            await t.post(102, 20002, '今晚晴天')
            await t.post(103, 20003, '今天在捏杯子')
            await t.settle()
            assert.equal(t.sent.length, 0)
            assert.equal(calls.length, 1)
            assert.equal(calls[0]!.split('喜欢看星星').length - 1, 1)
            const group = t.runtime.runtimeManager.groupSocialRuntime(scope)!
            assert.deepEqual(group.social!.view(a, 0).model.map(h => h.claim), ['喜欢观星'])
            assert.deepEqual(group.social!.view(b, 0).model.map(h => h.claim), ['喜欢陶艺'])
            await t.post(104, 20003, '你觉得呢', true)
            await t.settle()
            assert.equal(calls.length, 2)
            assert.ok(!calls[1]!.includes('喜欢看星星'))
            assert.ok(t.chatRequests.length, JSON.stringify(t.sent))
            assert.match(t.chatRequests.at(-1)!, /喜欢观星/)
            assert.match(t.chatRequests.at(-1)!, /喜欢陶艺/)
            assert.match(t.chatRequests.at(-1)!, /本轮发言人（数据）/)
            assert.ok(t.chatRequests.at(-1)!.includes(b))
            await t.post(105, 20003, '在另一个群找你', true, GROUP + 1)
            await t.settle()
            assert.ok(!t.chatRequests.at(-1)!.includes('喜欢观星'))
            const id = t.runtime.identityService.instanceFor('onebot', anonymizeUserId('20003'))!
            assert.equal(t.runtime.runtimeManager.get(id).workspace.extensionState(SOCIAL_STATE_KEY), null)
        } finally {
            await t.report.close()
            await t.runtime.close()
        }
        const reopened = setup(options)
        try {
            assert.deepEqual(reopened.runtime.runtimeManager.groupSocialRuntime(scope)!.social!.view(a, 0).model.map(h => h.claim), ['喜欢观星'])
        } finally { await reopened.runtime.close() }
    })

    it('answers an open invitation at normal willingness, without sending the internal monologue', async () => {
        const thinker: LLMProvider = {
            name: 'group-thinker', model: 'fixture',
            async complete() {
                const text = JSON.stringify({ turn: 'open_floor', decision: 'silent', meantConf: 0.9,
                    meant: '在向全群征集建议', innerOS: '这句内心独白只应出现在思考记录' })
                return { text, provider: this.name, model: this.model, usage: null, latencyMs: 0 }
            },
        }
        const t = setup({ thinker, listen: { speakThreshold: 0.6 } })
        await t.report.listen()
        try {
            await t.post(903, 20002, '大家有什么适合下雨天的活动推荐吗')
            await t.settle()
            assert.equal(t.sent.length, 1)
            assert.equal(t.sent[0]!.groupId, String(GROUP))
            assert.ok(!t.chatRequests[0]!.includes('这句内心独白'))
            assert.ok(!t.sent[0]!.text.includes('这句内心独白'))
        } finally {
            await t.report.close()
            t.runtime.close()
        }
    })

  it('learns only from confirmed voluntary topic replies, and retains evidence on restart and catalog edits', async () => {
      const dbPath = join(freshDir(), 'topic-history.db')
      const opts = { dbPath, interestId: 1, listen: { interestWeights: { 'AI 绘画': 0.8 } } }
      const t = setup(opts)
      let expectedWeight = 0
      await t.report.listen()
      try {
          const getWeights = createGroupInterests(t.runtime, opts.listen.interestWeights)
          for (let i = 0; i < 12; i++) {
              await t.post(100 + i, 20002 + i, '测试消息内容不应写入兴趣账本', false, GROUP + i % 2)
              await t.settle()
              expectedWeight = getWeights.current().find(e => e.label === 'AI 绘画')!.weight
              if (expectedWeight > 0.8) break
          }
          assert.ok(expectedWeight > 0.8)
          const [instance] = t.runtime.persistence.listInstances({ playerId: 'onebot:group-self' })
          const workspace = t.runtime.runtimeManager.get(instance!.id).workspace
          const ledger = workspace.integrity!.ledger
          const sent = t.sent.length
          assert.equal(ledger.records({ kind: 'fact' }).length, sent)
          await t.post(990, 22000, '这次直接问你', true)
          await t.settle()
          assert.equal(t.sent.length, sent + 1)
          assert.equal(ledger.records({ kind: 'fact' }).length, sent)
          assert.ok(!JSON.stringify(ledger.export().contents).includes('测试消息内容不应写入兴趣账本'))
          assert.ok(workspace.self.evolution!.verifyReplay().ok)
      } finally { await t.report.close(); t.runtime.close() }

      const reopened = setup({ ...opts, listen: { interestWeights: { 'AI 绘画': 0.8, '观星': 0.2 } } })
      try {
          const weights = createGroupInterests(reopened.runtime, { 'AI 绘画': 0.8, '观星': 0.2 }).current()
          assert.equal(weights.find(e => e.label === 'AI 绘画')?.weight, expectedWeight)
          assert.equal(reopened.runtime.persistence.listInstances({ playerId: 'onebot:group-self' }).length, 1)
      } finally { reopened.runtime.close() }
  })

  it('delivers a chat fallback without treating it as successful interest participation', async () => {
      const t = setup({ failChat: true, interestId: 1 })
      await t.report.listen()
      try {
          await t.post(749, 20719, '这项技术最近又有更新')
          await t.settle()
          assert.equal(t.sent.length, 1)
          const [instance] = t.runtime.persistence.listInstances({ playerId: 'onebot:group-self' })
          assert.equal(t.runtime.persistence.loadLedger(instance!.id).records.filter(r => r.kind === 'fact').length, 0)
      } finally { await t.report.close(); t.runtime.close() }
  })

  it('reads explicit operator weights and rejects invalid values', () => {
      assert.deepEqual(groupListenFromEnv({ ONEBOT_GROUP_LISTEN: 'true', ONEBOT_GROUP_INTEREST_WEIGHTS: '{"观星":0.75}' })?.interestWeights, { '观星': 0.75 })
      for (const raw of ['3', '[]', '{"观星":-1}', '{"观星":"1"}']) assert.throws(() => parseInterestWeights(raw))
  })

  it('weights the same unmentioned topic at the normal threshold; a silence decision still wins', async () => {
      for (const [weight, decision, expected] of [[0.9, 'reply', 1], [0.1, 'reply', 0], [0.9, 'silent', 0]] as const) {
          const t = setup({ interestId: 1, decision: () => decision,
              listen: { speakThreshold: 0.6, interestWeights: { 'AI 绘画': weight } } })
          await t.report.listen()
          try {
              await t.post(901, 20002, '新模型画出来的人物终于有五根手指了')
              await t.settle()
              assert.equal(t.sent.length, expected)
              assert.match(t.thinkPrompts[0]!, /1\. AI 绘画/)
          } finally {
              await t.report.close()
              t.runtime.close()
          }
      }
  })

  it('unknown interest ids cannot increase willingness and unrelated topics can still be answered', async () => {
      for (const [threshold, expected] of [[0.6, 0], [0.5, 1]] as const) {
          const t = setup({ interestId: 999, listen: { speakThreshold: threshold } })
          await t.report.listen()
          try {
              await t.post(902, 20002, '有人知道明天几点开门吗')
              await t.settle()
              assert.equal(t.sent.length, expected)
          } finally {
              await t.report.close()
              t.runtime.close()
          }
      }
  })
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

  it('with Conduct, naming the character is answered directly instead of being overheard', async () => {
    const t = setup({ conduct: true, decision: () => 'silent', listen: { wait: { minMs: 40, maxMs: 40 }, cooldownMs: 0, speakThreshold: 0 } })
    await t.report.listen()
    try {
      await t.post(1, 20002, `${t.runtime.template.profile.name}，你觉得呢`)
      await t.settle()
      assert.equal(t.sent.length, 1, 'answered like an @-mention')
      assert.equal(t.thinkPrompts.length, 0, 'not handed to the overheard pass')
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
