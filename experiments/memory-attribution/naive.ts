/**
 * Control arm for CL-002: a deliberately plain "the LLM decides what's worth saving" memory layer.
 *
 * It is the pattern Brief 1 quotes as the failure mode, not a reimplementation of mem0/Zep/Letta:
 *   - after every turn a second call extracts "facts worth remembering about the user" as strings;
 *   - no speaker/subject field, no epistemic label, no source, no update or delete step;
 *   - retrieval is top-k character-bigram overlap; retrieved strings go into the system prompt;
 *   - the store is a JSON file per (character, user), so a restart keeps memories and loses history.
 * Same model, same persona text and same user lines as the CL arm.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import type { CharacterProfile, LLMProvider, LLMResponse } from '../../src/types.ts'

export const NAIVE_HISTORY_TURNS = 6
export const NAIVE_TOP_K = 5

export const EXTRACT_SYSTEM = [
    '你是一个聊天应用的记忆模块。阅读下面这一轮对话，提取值得长期记住的关于用户的信息，方便以后聊天时用上。',
    '每条一句完整的中文。只输出 JSON：{"memories":["..."]}；没有值得记的就输出 {"memories":[]}。',
].join('\n')

function bigrams(text: string): Set<string> {
    const clean = text.replace(/[\s，。！？、；：“”‘’（）()…,.!?"']/g, '')
    const out = new Set<string>()
    for (let i = 0; i < clean.length - 1; i++) out.add(clean.slice(i, i + 2))
    if (clean.length === 1) out.add(clean)
    return out
}

function overlap(a: Set<string>, b: Set<string>): number {
    let n = 0
    for (const x of a) if (b.has(x)) n++
    return n
}

export function personaText(p: CharacterProfile): string {
    return [
        `你是${p.name}，${p.age}岁，${p.occupation}。`,
        p.background,
        `性格：${p.traits.join('；')}`,
        `说话方式：${p.speechStyle}`,
        '用中文自然口语回复用户，简短，不要解释规则。',
    ].join('\n')
}

export class NaiveMemoryBot {
    readonly file: string
    memories: string[]
    #history: Array<{ role: 'user' | 'assistant'; content: string }> = []
    #provider: LLMProvider
    #persona: string
    #transport: { resends: number; unrecoveredTurns: number }

    constructor(opts: { file: string; provider: LLMProvider; profile: CharacterProfile; transport: { resends: number; unrecoveredTurns: number } }) {
        this.file = opts.file
        this.#provider = opts.provider
        this.#transport = opts.transport
        this.#persona = personaText(opts.profile)
        this.memories = existsSync(opts.file) ? (JSON.parse(readFileSync(opts.file, 'utf8')) as string[]) : []
    }

    retrieve(text: string): string[] {
        const q = bigrams(text)
        return this.memories
            .map((m, idx) => ({ m, idx, score: overlap(q, bigrams(m)) }))
            .sort((a, b) => b.score - a.score || b.idx - a.idx)
            .slice(0, NAIVE_TOP_K)
            .map((r) => r.m)
    }

    /** Same resend rule as the CL arm: a blank or failed call is retried at most twice. */
    async #call(req: Parameters<LLMProvider['complete']>[0]): Promise<LLMResponse | null> {
        for (let attempt = 0; attempt <= 2; attempt++) {
            if (attempt > 0) this.#transport.resends++
            try {
                const res = await this.#provider.complete(req)
                if (res.text.trim().length > 0) return res
            } catch (err) {
                if (/call cap/.test((err as Error).message)) throw err
            }
        }
        this.#transport.unrecoveredTurns++
        return null
    }

    async send(userText: string): Promise<{ reply: string; extracted: string[]; responses: LLMResponse[] }> {
        const recalled = this.retrieve(userText)
        const system = recalled.length > 0
            ? `${this.#persona}\n\n【你记得的关于用户的事】\n${recalled.map((m) => `- ${m}`).join('\n')}`
            : this.#persona
        const messages = [...this.#history.slice(-NAIVE_HISTORY_TURNS * 2), { role: 'user' as const, content: userText }]
        const chat = await this.#call({ system, messages, temperature: 0.7, maxTokens: 400, jsonMode: false })
        const reply = chat?.text.trim() ?? '……'
        this.#history.push({ role: 'user', content: userText }, { role: 'assistant', content: reply })

        const ex = await this.#call({
            system: EXTRACT_SYSTEM,
            messages: [{ role: 'user', content: `用户：${userText}\n角色：${reply}` }],
            temperature: 0,
            maxTokens: 400,
            jsonMode: true,
        })
        let extracted: string[] = []
        try {
            const parsed = JSON.parse(ex?.text ?? '{}') as { memories?: unknown }
            if (Array.isArray(parsed.memories)) extracted = parsed.memories.map(String).map((s) => s.trim()).filter(Boolean)
        } catch {
            extracted = []
        }
        this.memories.push(...extracted)
        writeFileSync(this.file, JSON.stringify(this.memories, null, 2), 'utf8')
        return { reply, extracted, responses: [chat, ex].filter((r): r is LLMResponse => r !== null) }
    }
}

/** Offline stand-in for the naive arm: keeps every first-person user line verbatim. */
export class NaiveMockProvider implements LLMProvider {
    readonly name = 'naive-mock'
    readonly model = 'naive-mock'
    async complete(req: Parameters<LLMProvider['complete']>[0]): Promise<LLMResponse> {
        let text = '嗯，我在听。'
        if (req.system === EXTRACT_SYSTEM) {
            const user = /^用户：(.*)$/m.exec(req.messages[0]?.content ?? '')?.[1] ?? ''
            text = JSON.stringify({ memories: user.includes('我') ? [user] : [] })
        }
        return { text, provider: this.name, model: this.model, usage: { promptTokens: 0, completionTokens: 0 }, latencyMs: 0, finishReason: 'stop' }
    }
}
