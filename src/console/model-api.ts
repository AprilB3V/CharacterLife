/** Owner-console model connections. Only protected keys and environment references reach disk. */
import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { RuntimeBundle } from '../api/runtime-factory.ts'
import { chooseProvider } from '../api/runtime-factory.ts'
import { MockProvider } from '../conversation/providers/mock.ts'
import { DeepSeekProvider, ProviderError, deepSeekConfigFromEnv, isLocalBaseUrl } from '../conversation/providers/deepseek.ts'
import { reasoningBody, resolveReasoningMode } from '../conversation/providers/reasoning.ts'
import type { ReasoningMode } from '../conversation/providers/reasoning.ts'
import {
    MODEL_PRESETS, ModelSettingsError, listRemoteModels, normalizeBaseUrl, parseDraft, presetById, probeModel,
    writeModelSettings,
} from '../conversation/providers/model-settings.ts'
import type { ModelDraft } from '../conversation/providers/model-settings.ts'
import { describeProfile, openKey, protectProfile, readConsoleSettings } from './model-keys.ts'
import type { ConsoleProfile, ConsoleSettings, Credentials } from './model-keys.ts'

const PROBE_TIMEOUT_MS = 30_000

export interface ModelApiOptions {
    env?: NodeJS.ProcessEnv
    /** Test seam for the network. */
    fetchImpl?: typeof fetch
}

function sameOrigin(saved: string | undefined, baseUrl: string): boolean {
    try { return !!saved && new URL(saved).origin === new URL(baseUrl).origin } catch { return false }
}

function connectionUrl(raw: string | undefined): string {
    if (!raw || !isLocalBaseUrl(raw)) return normalizeBaseUrl(raw)
    const url = new URL(raw)
    // Reuse the shared loopback URL validation for all hosts supported by the provider, including *.localhost.
    const hostname = url.hostname
    url.hostname = 'localhost'
    return normalizeBaseUrl(url.href).replace('://localhost', `://${hostname}`)
}

function draftCredentials(draft: ModelDraft, baseUrl: string, settings: ConsoleSettings, env: NodeJS.ProcessEnv, keyMode: unknown): Credentials {
    if (keyMode === 'none') {
        if (!isLocalBaseUrl(baseUrl)) throw new ModelSettingsError('MISSING_KEY', '只有本机模型可以不填 API Key')
        return {}
    }
    if (keyMode === 'env') {
        if (!draft.apiKeyEnv) throw new ModelSettingsError('MISSING_KEY', '请填写环境变量名')
        return { apiKeyEnv: draft.apiKeyEnv }
    }
    if (draft.apiKey) return { apiKey: draft.apiKey }
    if (draft.apiKeyEnv) return { apiKeyEnv: draft.apiKeyEnv }
    const saved = settings.profiles.find(item => item.id === draft.id)
    if (saved && sameOrigin(saved.baseUrl, baseUrl)) {
        if (saved.apiKeyDpapi) return { apiKeyDpapi: saved.apiKeyDpapi }
        if (saved.apiKey) return { apiKey: saved.apiKey }
        if (saved.apiKeyEnv) return { apiKeyEnv: saved.apiKeyEnv }
    }
    const preset = presetById(draft.preset)
    if (preset?.keyEnv && sameOrigin(preset.baseUrl, baseUrl) && env[preset.keyEnv]?.trim()) return { apiKeyEnv: preset.keyEnv }
    try {
        const configured = deepSeekConfigFromEnv(env)
        if (configured?.apiKey && sameOrigin(configured.baseUrl, baseUrl)) {
            return { apiKeyEnv: env.CHARACTERLIFE_MODEL_API_KEY?.trim() ? 'CHARACTERLIFE_MODEL_API_KEY' : 'DEEPSEEK_API_KEY' }
        }
    } catch { /* An incomplete environment configuration does not supply a default key. */ }
    if (isLocalBaseUrl(baseUrl)) return {}
    throw new ModelSettingsError('MISSING_KEY', '请填写 API Key')
}

export function createModelApi(runtime: RuntimeBundle, opts: ModelApiOptions = {}) {
    const env = opts.env ?? process.env
    const path = runtime.modelSettingsPath
    const model = runtime.chatModel
    const fetchImpl = opts.fetchImpl ?? fetch
    const load = () => readConsoleSettings(path)
    let startupWarning: string | null = null
    let pending = Promise.resolve()

    // Read, protect and commit one mutation at a time while DPAPI runs outside the event loop.
    function update<T>(action: () => Promise<T>): Promise<T> {
        const result = pending.then(action)
        pending = result.then(() => {}, () => {})
        return result
    }

    function readDraft(body: Record<string, unknown>, settings: ConsoleSettings) {
        const draft = parseDraft(body)
        const baseUrl = connectionUrl(draft.baseUrl)
        const credentials = draftCredentials(draft, baseUrl, settings, env, body.keyMode)
        return { draft, baseUrl, credentials }
    }

    function requestFor(key: string): typeof fetch {
        return async (url, init) => {
            let response: Response
            try {
                const headers = new Headers(init?.headers)
                if (!key) headers.delete('authorization')
                response = await fetchImpl(url, { ...init, headers })
            } catch {
                if (init?.signal?.aborted) throw new DOMException('模型请求已超时', 'AbortError')
                throw new ProviderError('无法连接模型服务，请检查接口地址、Key 格式和网络。')
            }
            if (response.ok) return response
            // A vendor may echo the Authorization header in its error body.
            await response.body?.cancel().catch(() => {})
            return new Response(null, { status: response.status || 502 })
        }
    }

    async function providerFor(draft: ModelDraft, baseUrl: string, credentials: Credentials, probe = false) {
        if (!draft.model) throw new ModelSettingsError('INVALID_FIELD', '请先填写模型名称')
        const mode = resolveReasoningMode(draft.model, draft.reasoning as ReasoningMode | null)
        const key = await openKey(credentials, baseUrl, env)
        return new DeepSeekProvider({ apiKey: key, baseUrl, model: draft.model, name: draft.preset,
            timeoutMs: probe ? Math.min(draft.timeoutMs ?? PROBE_TIMEOUT_MS, PROBE_TIMEOUT_MS) : draft.timeoutMs,
            extraBody: reasoningBody(mode), fetchImpl: requestFor(key) })
    }

    function environmentSelection() {
        const fallback = chooseProvider()
        return { ...fallback, source: fallback.provider instanceof MockProvider ? 'mock' : 'env' }
    }

    async function selection(settings: ConsoleSettings) {
        if (settings.active === null) return environmentSelection()
        const profile = settings.profiles.find(item => item.id === settings.active)
        if (!profile) throw new ModelSettingsError('NOT_FOUND', '配置不存在')
        return { provider: await providerFor(profile, connectionUrl(profile.baseUrl), profile),
            note: `后台配置「${profile.label}」`, source: `console:${profile.id}` }
    }

    function requireCurrent(snapshot: ConsoleSettings) {
        if (!isDeepStrictEqual(snapshot, load())) throw new ModelSettingsError('SETTINGS_CHANGED', '模型配置刚刚被修改，请刷新后重试。')
    }

    async function persist(before: ConsoleSettings, next: ConsoleSettings, changeModel: boolean) {
        if (!path) throw new ModelSettingsError('READ_ONLY', '当前数据库在内存中，无法保存模型配置（可设置 CHARACTERLIFE_MODEL_SETTINGS）')
        const selected = changeModel ? await selection(next) : null
        const profiles: ConsoleProfile[] = []
        for (const profile of next.profiles) profiles.push(await protectProfile(profile))
        requireCurrent(before)
        writeModelSettings(path, { ...next, profiles })
        if (selected) {
            model.swap(selected.provider, selected.note, selected.source)
            startupWarning = null
        }
    }

    function requireUnlocked() {
        if (model.source === 'explicit') throw new ModelSettingsError('LOCKED', '本进程的模型由代码注入，后台不能切换')
    }

    return {
        async initialize() {
            // The runtime is assembled before the console. Restore its shared live provider before listening.
            await update(async () => {
                startupWarning = null
                try {
                    const settings = load()
                    if (settings.profiles.some(profile => profile.apiKey !== undefined)) {
                        try { await persist(settings, settings, false) }
                        catch (error) {
                            startupWarning = error instanceof ModelSettingsError ? error.message : '旧 Key 迁移失败，请检查配置文件的写入权限。'
                        }
                    }
                    const latest = load()
                    if (model.source !== 'explicit' && (latest.active || model.source.startsWith('console:'))) {
                        const selected = await selection(latest)
                        requireCurrent(latest)
                        model.swap(selected.provider, selected.note, selected.source)
                    }
                } catch (error) {
                    if (model.source.startsWith('console:')) {
                        const fallback = environmentSelection()
                        model.swap(fallback.provider, fallback.note, fallback.source)
                    }
                    startupWarning = error instanceof ModelSettingsError ? error.message : '无法恢复模型配置，请检查配置文件。'
                }
            })
        },

        describe() {
            const settings = load()
            const current = { name: model.name, model: model.model, note: model.note, source: model.source,
                mock: model.inner instanceof MockProvider, settings: runtime.describe().provider.settings }
            return { current, presets: MODEL_PRESETS, writable: path !== null, path, dpapi: process.platform === 'win32', startupWarning,
                active: settings.active, profiles: settings.profiles.map(item => describeProfile(item, env)), locked: model.source === 'explicit' }
        },

        async test(body: Record<string, unknown>) {
            const { draft, baseUrl, credentials } = readDraft(body, load())
            return probeModel(await providerFor(draft, baseUrl, credentials, true))
        },

        async models(body: Record<string, unknown>) {
            const { baseUrl, credentials } = readDraft(body, load())
            const key = await openKey(credentials, baseUrl, env)
            return { models: await listRemoteModels(baseUrl, key, requestFor(key)) }
        },

        save(body: Record<string, unknown>) {
            return update(async () => {
                requireUnlocked()
                const settings = load()
                const { draft, baseUrl, credentials } = readDraft(body, settings)
                if (!draft.model) throw new ModelSettingsError('INVALID_FIELD', '请先填写模型名称')
                if (credentials.apiKeyEnv) await openKey(credentials, baseUrl, env)
                const preset = presetById(draft.preset) ?? presetById('custom')!
                const existing = settings.profiles.find(item => item.id === draft.id)
                const id = existing?.id ?? `m_${randomBytes(4).toString('hex')}`
                const profile: ConsoleProfile = { id, label: draft.label || `${preset.label} · ${draft.model}`, preset: preset.id,
                    baseUrl, model: draft.model, ...credentials, reasoning: (draft.reasoning as ReasoningMode | null) ?? null,
                    ...(draft.timeoutMs ? { timeoutMs: draft.timeoutMs } : {}), updatedAt: new Date().toISOString() }
                const profiles = existing ? settings.profiles.map(item => item.id === id ? profile : item) : [...settings.profiles, profile]
                const activated = body.activate === true || settings.active === id
                await persist(settings, { ...settings, profiles, active: activated ? id : settings.active }, activated)
                return { id, activated, message: activated ? `已保存并切换到「${profile.label}」，下一句对话起生效` : `已保存「${profile.label}」` }
            })
        },

        use(id: string | null) {
            return update(async () => {
                requireUnlocked()
                const settings = load()
                await persist(settings, { ...settings, active: id }, true)
                return { message: id === null ? `已改用环境变量配置：${model.note}` : `已切换到 ${model.model}，下一句对话起生效` }
            })
        },

        remove(id: string) {
            return update(async () => {
                const settings = load()
                const profile = settings.profiles.find(item => item.id === id)
                if (!profile) throw new ModelSettingsError('NOT_FOUND', '配置不存在')
                const active = settings.active === id ? null : settings.active
                const changeModel = active !== settings.active && model.source !== 'explicit'
                await persist(settings, { ...settings, profiles: settings.profiles.filter(item => item.id !== id), active }, changeModel)
                return { message: `已删除「${profile.label}」${changeModel ? `，已回到 ${model.note}` : ''}` }
            })
        },
    }
}

export type ModelApi = ReturnType<typeof createModelApi>
