import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isLocalBaseUrl } from '../conversation/providers/deepseek.ts'
import { emptyModelSettings, ModelSettingsError, publicProfile } from '../conversation/providers/model-settings.ts'
import type { ModelProfile, ModelSettings } from '../conversation/providers/model-settings.ts'

export interface ConsoleProfile extends ModelProfile {
    apiKeyDpapi?: { blob: string; suffix: string }
}

export interface ConsoleSettings extends ModelSettings {
    profiles: ConsoleProfile[]
}

/** Migration rewrites the file, so reject unsupported records instead of filtering them out. */
export function readConsoleSettings(path: string | null): ConsoleSettings {
    if (!path) return emptyModelSettings()
    let text: string
    try { text = readFileSync(path, 'utf8') }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyModelSettings()
        throw new ModelSettingsError('SETTINGS_UNREADABLE', '无法读取模型配置，请检查文件权限。')
    }
    let settings: ConsoleSettings
    try { settings = JSON.parse(text.replace(/^\uFEFF/, '')) }
    catch { throw new ModelSettingsError('INVALID_SETTINGS', '模型配置文件的 JSON 格式无效。') }
    if (!settings || (settings.version !== undefined && settings.version !== 1) || !Array.isArray(settings.profiles)
        || settings.profiles.some(item => !item || typeof item.id !== 'string' || typeof item.baseUrl !== 'string'
            || (item.apiKey != null && typeof item.apiKey !== 'string'))) {
        throw new ModelSettingsError('INVALID_SETTINGS', '无法识别模型配置版本或连接记录，请检查配置文件。')
    }
    const active = settings.profiles.some(item => item.id === settings.active) ? settings.active : null
    return { ...settings, version: 1, active }
}

const suffixOf = (key: string) => key.length > 4 ? key.slice(-4) : ''

/** Only ASCII-encoded bytes cross the pipes. Neither the command line nor errors contain key material. */
function dpapi(operation: 'Protect' | 'Unprotect', input: string, baseUrl: string): Promise<string> {
    if (process.platform !== 'win32') {
        throw new ModelSettingsError('DPAPI_UNAVAILABLE', '保存或读取本机 Key 需要 Windows DPAPI。也可以使用环境变量。')
    }
    const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const origin = Buffer.from(new URL(baseUrl).origin, 'utf8').toString('base64')
    const script = `$ErrorActionPreference = 'Stop'
        Add-Type -AssemblyName System.Security
        $origin = [Convert]::FromBase64String([Console]::In.ReadLine())
        $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
        $result = [Security.Cryptography.ProtectedData]::${operation}($bytes, $origin, [Security.Cryptography.DataProtectionScope]::CurrentUser)
        [Console]::Write([Convert]::ToBase64String($result))`
    const failure = () => new ModelSettingsError('DPAPI_FAILED', operation === 'Protect'
        ? 'Windows DPAPI 加密失败。请检查当前 Windows 账号，或改用环境变量。'
        : '此 Windows 账号或接口地址无法解密该 Key。请重新填写 Key 或改用环境变量。')
    return new Promise((resolve, reject) => {
        const child = execFile(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
            { windowsHide: true, timeout: 10_000, maxBuffer: 128 * 1024, encoding: 'utf8' }, (error, stdout) => {
                if (error || !stdout.trim()) reject(failure())
                else resolve(stdout.trim())
            })
        child.stdin!.on('error', () => reject(failure()))
        child.stdin!.end(`${origin}\n${input}`, 'ascii')
    })
}

export async function protectProfile({ apiKey, ...profile }: ConsoleProfile): Promise<ConsoleProfile> {
    const key = apiKey?.trim()
    if (!key) return profile
    const blob = await dpapi('Protect', Buffer.from(key, 'utf8').toString('base64'), profile.baseUrl)
    return { ...profile, apiKeyDpapi: { blob, suffix: suffixOf(key) } }
}

export type Credentials = Pick<ConsoleProfile, 'apiKey' | 'apiKeyDpapi' | 'apiKeyEnv'>

export async function openKey(credentials: Credentials, baseUrl: string, env: NodeJS.ProcessEnv): Promise<string> {
    if (credentials.apiKey) return credentials.apiKey
    if (credentials.apiKeyDpapi) {
        const blob = credentials.apiKeyDpapi.blob
        if (typeof blob !== 'string') throw new ModelSettingsError('DPAPI_FAILED', '加密 Key 格式无效，请重新填写。')
        return Buffer.from(await dpapi('Unprotect', blob, baseUrl), 'base64').toString('utf8')
    }
    if (!credentials.apiKeyEnv) return ''
    const key = env[credentials.apiKeyEnv]?.trim()
    if (!key) throw new ModelSettingsError('MISSING_KEY', `环境变量 ${credentials.apiKeyEnv} 没有设置`)
    return key
}

/** Listing connections needs only their metadata, even if a blob belongs to another Windows account. */
export function describeProfile({ apiKeyDpapi, ...profile }: ConsoleProfile, env: NodeJS.ProcessEnv) {
    const view = publicProfile(profile, env)
    if (apiKeyDpapi) {
        const suffix = typeof apiKeyDpapi.suffix === 'string' && apiKeyDpapi.suffix.length === 4 ? apiKeyDpapi.suffix : ''
        return { ...view, keySource: 'stored' as const, keyHint: `••••${suffix}`, keyProtected: true }
    }
    const key = profile.apiKey?.trim() || (profile.apiKeyEnv && env[profile.apiKeyEnv]?.trim())
    const keySource = key ? view.keySource : !profile.apiKeyEnv && isLocalBaseUrl(profile.baseUrl) ? 'not-needed' : 'missing'
    return { ...view, keySource, keyHint: key ? `••••${suffixOf(key)}` : null, keyProtected: false }
}
