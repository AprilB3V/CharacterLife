/**
 * OneBot 11 接入入口（HTTP 上报 + HTTP API 两条通道）。
 *
 * 拓扑：
 *
 *   QQ 客户端
 *     ↓ 消息
 *   网关程序（NapCat / Lagrange.OneBot / SnowLuma）── HTTP 上报 ──▶ 本服务 :8790/onebot/event
 *     ↑                                                                    │
 *     └────────────── HTTP API（send_private_msg / send_group_msg）◀──────┘
 *
 * 环境变量（全部可选，见 .env.example）：
 *   ONEBOT_API_BASE            网关 HTTP API 地址（必需），例如 http://127.0.0.1:3000
 *   ONEBOT_ACCESS_TOKEN        网关 access_token（与网关配置一致）
 *   ONEBOT_SECRET              上报签名密钥（与网关的 secret 一致，强烈建议配置）
 *   ONEBOT_HOST / ONEBOT_PORT  本服务监听地址/端口（默认 127.0.0.1:8790）
 *   ONEBOT_PATH                上报路径（默认 /onebot/event）
 *   ONEBOT_ALLOW_PUBLIC        允许非回环监听（默认 false；跨机部署才需要）
 *   ONEBOT_GROUP_MENTION_ONLY  群聊只在被 @ 时回应（默认 true）
 *   ONEBOT_GROUP_LISTEN        旁听群里所有消息，纳入上下文，由思考循环决定是否接话（默认 false）
 *   ONEBOT_GROUP_LISTEN_IDS    只旁听这些群号（逗号分隔，空 = 所有群；其他群仍只回 @）
 *   ONEBOT_GROUP_LISTEN_WAIT_MS 群里安静多久后才想一次（默认 8000-15000，期间消息合并）
 *   ONEBOT_GROUP_COOLDOWN_MS   开口后多久内不主动接话（默认 90000）
 *   ONEBOT_GROUP_MAX_PER_HOUR  每群每小时最多主动接话句数（默认 12）
 *   ONEBOT_GROUP_SPEAK_THRESHOLD 主动开口所需意愿 0~1（默认 0.6，越高越安静）
 *   ONEBOT_GROUP_CONTEXT_LINES 每群保留的上下文条数（默认 30，只在内存）
 *   ONEBOT_GROUP_NAMES         她会应答的别名（逗号分隔，角色名总是包含）
 *   ONEBOT_GROUP_THINK_WITH_CHAT 没配 CHARACTERLIFE_THINK_* 时用聊天模型做判断（默认 true）
 *   ONEBOT_ALLOW_GROUP_COMMANDS 群聊里 /help 这类指令无需 @（默认 true）
 *   ONEBOT_ANONYMIZE           把 QQ 号哈希成假名再落库（默认 true）
 *   ONEBOT_CAPTURE_NICKNAME    是否把昵称带进 displayName（默认 false）
 *   ONEBOT_SELF_ID             机器人 QQ 号（事件缺 self_id 时用于判断「被 @」）
 *   ONEBOT_PROACTIVE           是否声明主动消息能力（默认 true）
 *   ONEBOT_REPLY_WAIT_MS       回复前等待期，期间补充的消息并进同一轮（默认 3000-5000；0 关闭）
 *   ONEBOT_SPLIT_REPLIES       回复按行拆成多条发送、去掉句尾句号（默认 true）
 *   ONEBOT_CONVERSATION_STYLE  学习对方的说话方式与发送节奏，作为资料给回复模型（默认 true）
 *   CHARACTERLIFE_CHARACTER_PACK   可选：角色包目录（docs/CHARACTER_PACK.md），不填用默认角色沈知微
 *   CHARACTERLIFE_CHARACTER_MODULE 可选：角色模块路径（导出 profile / voice），与角色包二选一
 *   CHARACTERLIFE_DB / CHARACTERLIFE_WORLD / DEEPSEEK_API_KEY 同其他入口
 *
 * 运行：
 *   node examples/onebot/server.ts
 *   # 然后在网关里把「HTTP 上报地址」填成 http://127.0.0.1:8790/onebot/event，
 *   # secret 与本服务的 ONEBOT_SECRET 保持一致。
 */

import { loadEnvConfig, assembleRuntime } from '../../src/api/runtime-factory.ts'
import { bootConsole } from '../console-boot.ts'
import { createOneBotReportServer } from '../../src/adapters/onebot/report-server.ts'
import { loadCharacterFromEnv, prepareCharacterDatabase } from '../character-module.ts'

const env = loadEnvConfig()
if (!env.onebot) {
  console.error('❌ 缺少 ONEBOT_API_BASE（网关 HTTP API 地址），无法启动 OneBot 服务')
  console.error('   离线体验请运行：node examples/onebot/demo.ts')
  console.error('   示例：$env:ONEBOT_API_BASE = "http://127.0.0.1:3000"')
  process.exit(2)
}

const cfg = env.onebot
const { template } = await loadCharacterFromEnv()
const conversationStyle = process.env.ONEBOT_CONVERSATION_STYLE?.trim().toLowerCase() !== 'false'
const runtime = assembleRuntime({
  dbPath: env.dbPath,
  ...(template ? { template } : {}),
  worldId: process.env.CHARACTERLIFE_WORLD ?? 'world_onebot',
  conversationStyle: conversationStyle,
  thinkWithChat: cfg.thinkWithChat,
  onebot: {
    baseUrl: cfg.baseUrl,
    vision: cfg.vision,
    accessToken: cfg.accessToken,
    proactive: cfg.proactive,
    parse: cfg.parse,
    splitReplies: cfg.splitReplies,
    ...(cfg.maxParts !== undefined ? { maxParts: cfg.maxParts } : {}),
  },
})

const prepared = prepareCharacterDatabase(runtime, env.dbPath)
for (const u of prepared.upgrades) console.log(`角色已更新：${u.instanceId} v${u.from} → v${u.to}（记忆保留）`)
if (prepared.problem) {
  console.error(`❌ ${prepared.problem}`)
  runtime.close()
  process.exit(2)
}

const handle = createOneBotReportServer({
  runtime,
  secret: cfg.secret,
  path: cfg.path,
  host: cfg.host,
  port: cfg.port,
  allowNonLoopback: cfg.allowNonLoopback,
  replyWait: cfg.replyWait,
  groupListen: cfg.groupListen,
})

const { url } = await handle.listen()
console.log(`OneBot 上报监听 ${url}${cfg.path}`)
console.log(`网关 API：${runtime.onebotAdapter!.describe()}`)
console.log(`数据库：${env.dbPath}`)
console.log(`角色：${runtime.template.profile.name}（${runtime.template.id} v${runtime.template.version}）`)
console.log(`对话格式：${conversationStyle ? '学习对方说话方式与节奏' : '关闭'}`)
console.log(`回复节奏：${cfg.replyWait ? `等待 ${cfg.replyWait.minMs}~${cfg.replyWait.maxMs}ms 合并补充消息` : '立即回复'}，${cfg.splitReplies ? '按行拆条发送' : '整条发送'}`)
const gl = cfg.groupListen
if (handle.groupListener && runtime.thinkProvider) {
    const { topics, learning } = handle.groupListener.interestPolicy
    console.log(`群聊兴趣加权：${topics} 项，Self 检定账本${learning ? '已接入' : '未启用'}`)
}
const conductOn = !!runtime.describe().adapters.onebot?.conduct
console.log(`群聊策略：${gl
  ? `旁听全部消息并自主决定是否接话（${gl.groups?.length ? `群 ${gl.groups.length} 个` : '所有群'}，冷却 ${Math.round((gl.cooldownMs ?? 0) / 1000)}s，每小时最多 ${gl.maxPerHour} 句，阈值 ${gl.speakThreshold}；思考模型：${runtime.thinkProvider ? runtime.thinkProvider.model : '无，只记上下文'}）`
  : conductOn ? 'Conduct 已开启，识别 @、直接点名和本群引用，按群节奏回应'
  : cfg.parse.groupMentionOnly === false ? '每条消息都回应（慎用）' : '仅被 @ 或 /指令时回应'}${gl && conductOn ? '；Conduct 已开启（点名、引用按直接对话处理）' : ''}`)
console.log(`隐私：${cfg.parse.anonymizeUserIds === false ? '⚠ 直接存 QQ 号' : 'QQ 号哈希为假名后落库'}`)
console.log(`上报签名：${cfg.secret ? '已启用' : '⚠ 未配置 secret（任何本机进程都能伪造消息）'}`)
const ownerConsole = await bootConsole(runtime)

const shutdown = async (): Promise<void> => {
  console.log('\n正在等待在途事件处理完…')
  await Promise.allSettled([handle.close(), ownerConsole?.close()])
  await runtime.close()
  process.exit(0)
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
