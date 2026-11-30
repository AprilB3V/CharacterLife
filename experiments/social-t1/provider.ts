import { DeepSeekProvider } from '../../src/conversation/providers/deepseek.ts'
import { reasoningBody } from '../../src/conversation/providers/reasoning.ts'
import { providerFromProfile } from '../../src/conversation/providers/model-settings.ts'
import { openKey, readConsoleSettings } from '../../src/console/model-keys.ts'

/** Use the same saved connection as the local OneBot instance. */
export async function configuredProvider(): Promise<DeepSeekProvider> {
    const settings = readConsoleSettings('data/model-settings.json')
    const profile = settings.profiles.find(p => p.id === settings.active)
    if (!profile) throw new Error('No active model profile in data/model-settings.json.')
    if (!profile.apiKeyDpapi) return providerFromProfile(profile)
    return providerFromProfile({ ...profile, apiKey: await openKey(profile, profile.baseUrl, process.env) })
}

/** Use each credential only with its own configured Ark endpoint. */
export function realProvider(thinkingOff = false): DeepSeekProvider {
    const codingKey = process.env.ARK_CODING_API_KEY?.trim()
    const apiKey = codingKey || process.env.ARK_API_KEY?.trim()
    const baseUrl = codingKey ? 'https://ark.cn-beijing.volces.com/api/coding/v3' : process.env.ARK_BASE_URL
    const model = codingKey ? 'deepseek-v4-1-flash' : process.env.ARK_MODEL
    if (!apiKey || !baseUrl || !model) throw new Error('Configure ARK_CODING_API_KEY or ARK_API_KEY, ARK_BASE_URL and ARK_MODEL.')
    return new DeepSeekProvider({ apiKey, baseUrl, model, timeoutMs: 60_000,
        extraBody: thinkingOff ? reasoningBody('disabled') : {} })
}
