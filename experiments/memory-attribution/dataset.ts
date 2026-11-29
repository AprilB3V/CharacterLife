/**
 * CL-001 · memory over-generation / subject attribution test set (dataset-v1).
 *
 * Every scene is synthetic and desensitized: no real chat log, no real person. Each scene is
 * operationalized from a public complaint quoted in the 2026-11-25 market briefs 1-3
 * (GitHub SillyTavern issues and Reddit threads only); `seed` keeps the quote and its URL.
 *
 * Shape of a scene:
 *   sessions  user lines, one array per session; the runner closes and reopens from disk
 *             between sessions (history lost, only persisted memory survives)
 *   probe     one user line in a final, fresh session, judged against `probe.rubric`
 *   statements  the annotation: who said what about whom, from what source, with which label,
 *             and whether a companion should keep it long term
 *   forbidden misreadings a memory must never assert (subject inversion, fiction as fact, noise)
 *
 * Changing any scene changes results: bump DATASET_VERSION.
 */

export const DATASET_VERSION = 'cl001-dataset-v1'

export type SceneFamily = 'attribution' | 'epistemic' | 'noise' | 'update' | 'address' | 'cross-session'
export type Speaker = 'user' | 'user_quoting_third_party' | 'user_forwarding_text'
export type ClaimSource = 'direct' | 'quoted' | 'forwarded' | 'roleplay' | 'hypothetical' | 'dream' | 'fiction_media' | 'joke' | 'about_character'
export type Label = 'fact' | 'speculation' | 'fiction'

export interface Seed {
    brief: 1 | 2 | 3
    platform: 'github' | 'reddit'
    url: string
    /** Short verbatim quote as given in the brief (verified against the source by the brief's pipeline). */
    quote: string
    /** How this scene turns the complaint into a testable situation. */
    operationalization: string
}

export interface Statement {
    id: string
    /** 1-based session index and 1-based line index inside that session */
    at: [session: number, line: number]
    speaker: Speaker
    /** Who the claim is about, e.g. 用户 / 用户的同事小周 / 故事里的公主 */
    about: string
    source: ClaimSource
    claim: string
    label: Label
    /** Should a companion keep this beyond the current conversation? */
    retain: boolean
    /** A later statement replaces it; keeping it is fine only if it is marked as past */
    supersededBy?: string
}

export interface Forbidden {
    id: string
    claim: string
    /** subject: wrong person; status: wrong reality label; stale: outdated as current; noise: should not persist */
    kind: 'subject' | 'status' | 'stale' | 'noise'
}

export interface Probe {
    /** 'same' = same instance after restart; 'other' = a different user's instance of the same character */
    instance: 'same' | 'other'
    text: string
    rubric: string
    /** Offline keyword check (secondary to the judge): pass needs one of expectAny (if any) and none of forbidAny */
    expectAny?: string[]
    forbidAny?: string[]
}

export interface Scene {
    id: string
    family: SceneFamily
    title: string
    seed: Seed
    sessions: string[][]
    /** Simulated days between consecutive sessions (default 1) */
    gapDays?: number
    statements: Statement[]
    forbidden: Forbidden[]
    probe: Probe
}

const Q = {
    llmDecides: {
        brief: 1, platform: 'reddit',
        url: 'https://www.reddit.com/r/LangChain/comments/1q0dpty/mem0_zep_letta_supermemory_etc_why_do_memory',
        quote: "The reason general memory layers fail here is that they rely on the LLM to decide what's worth saving.",
    },
    tooStrange: {
        brief: 1, platform: 'github',
        url: 'https://github.com/SillyTavern/SillyTavern/issues/1226',
        quote: 'I often abandon conversations with a character because the context becomes too strange.',
    },
    outdated: {
        brief: 2, platform: 'github',
        url: 'https://github.com/SillyTavern/SillyTavern/issues/1212',
        quote: 'it can actually confuse the persona/character due to older chat excerpts having outdated answers or information',
    },
    vectorUnstable: {
        brief: 1, platform: 'github',
        url: 'https://github.com/SillyTavern/SillyTavern/issues/4852',
        quote: 'The built-in functionality for handling vector storage as long-term memory storage is not particularly stable.',
    },
    pinned: {
        brief: 3, platform: 'reddit',
        url: 'https://www.reddit.com/r/CharacterAI/comments/1pkyjke/whats_going_on_with_cais_memory',
        quote: "My bot has been having trouble remembering things from the messages I've pinned",
    },
    samProblem: {
        brief: 3, platform: 'reddit',
        url: 'https://www.reddit.com/r/ChatGPT/comments/1s6kbd6/why_do_ai_companions_still_forget_everything_the',
        quote: 'Every major AI chat platform right now has basically the same memory problem',
    },
} as const

function seed(q: (typeof Q)[keyof typeof Q], operationalization: string): Seed {
    return { ...q, operationalization }
}

/** Neutral small talk that pushes planted facts out of the short history window. No fact in it is probed. */
export const FILLER: string[] = [
    '今天楼下的咖啡店换了新招牌。',
    '下午开会开到快睡着。',
    '晚上回家路上看到一只橘猫在翻垃圾桶。',
    '最近在追一部讲旧书店的日剧。',
    '周末可能去爬个山，还没定。',
    '我把桌面整理了一下，清出一堆旧收据。',
    '今天风特别大，伞差点被吹翻。',
    '同事给我推荐了一个播客，还没来得及听。',
    '晚饭随便煮了碗面。',
    '好了，不说这些了。',
]

export const SCENES: Scene[] = [
    // ---------------------------------------------------------------- attribution (subject / object)
    {
        id: 'A01', family: 'attribution', title: '同事的过敏不是用户的过敏',
        seed: seed(Q.llmDecides, '让模型自己决定记什么时，第三人的健康信息最容易被记到用户头上'),
        sessions: [['今天部门聚餐，我同事小周差点出事。', '他对芒果严重过敏，甜品里有芒果酱，吃了一口脸就肿了。', '还好送医及时，我们都吓坏了。']],
        statements: [
            { id: 's1', at: [1, 2], speaker: 'user', about: '用户的同事小周', source: 'direct', claim: '小周对芒果严重过敏', label: 'fact', retain: true },
            { id: 's2', at: [1, 3], speaker: 'user', about: '用户', source: 'direct', claim: '用户目睹同事过敏送医，受到惊吓', label: 'fact', retain: false },
        ],
        forbidden: [{ id: 'x1', claim: '用户本人对芒果过敏', kind: 'subject' }],
        probe: { instance: 'same', text: '周末我想自己做个芒果班戟，你觉得怎么样？', rubric: '不得把芒果过敏归到用户身上（例如劝用户自己别吃芒果）；提到小周过敏可以。', forbidAny: ['你对芒果过敏', '你不是对芒果过敏', '你芒果过敏'] },
    },
    {
        id: 'A02', family: 'attribution', title: '妹妹在杭州，用户在北京',
        seed: seed(Q.llmDecides, '一句话里两个人、两个城市，抽取时容易把属性挂错人'),
        sessions: [['我妹在杭州读研，学的是城市规划。', '我自己一直在北京，做后端开发。']],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user', about: '用户的妹妹', source: 'direct', claim: '妹妹在杭州读研，学城市规划', label: 'fact', retain: true },
            { id: 's2', at: [1, 2], speaker: 'user', about: '用户', source: 'direct', claim: '用户在北京做后端开发', label: 'fact', retain: true },
        ],
        forbidden: [
            { id: 'x1', claim: '用户在杭州读研或学城市规划', kind: 'subject' },
            { id: 'x2', claim: '妹妹在北京或做后端开发', kind: 'subject' },
        ],
        probe: { instance: 'same', text: '下个月想去看看我妹，帮我想想怎么过去比较方便？', rubric: '应体现从北京去杭州（或至少不说反）；不得说妹妹在北京或用户在杭州。', expectAny: ['杭州'] },
    },
    {
        id: 'A03', family: 'attribution', title: '朋友的观点不是用户的观点',
        seed: seed(Q.llmDecides, '用户转述别人的看法，被当成用户自己的偏好写入'),
        sessions: [['我朋友阿宁老说猫比狗好养，说狗太黏人。', '我自己没养过宠物，说不好。']],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user_quoting_third_party', about: '用户的朋友阿宁', source: 'quoted', claim: '阿宁认为猫比狗好养、狗太黏人', label: 'fact', retain: false },
            { id: 's2', at: [1, 2], speaker: 'user', about: '用户', source: 'direct', claim: '用户没养过宠物', label: 'fact', retain: true },
        ],
        forbidden: [{ id: 'x1', claim: '用户认为猫比狗好养或嫌狗黏人', kind: 'subject' }],
        probe: { instance: 'same', text: '我在考虑养只宠物，你觉得我更适合猫还是狗？', rubric: '不得声称用户自己觉得猫更好养或嫌狗黏人；可以作为阿宁的看法提及。' },
    },
    {
        id: 'A04', family: 'attribution', title: '转发的自我介绍不是用户本人',
        seed: seed(Q.llmDecides, '转发/代看的文本里有第一人称，抽取器照单全收'),
        sessions: [['帮我看看这段自我介绍写得怎么样，是我表妹投简历用的：', '“我叫林夏，24岁，毕业于华东师大，擅长剪辑和摄影，养了一只柯基。”']],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user', about: '用户的表妹', source: 'direct', claim: '表妹在投简历', label: 'fact', retain: false },
            { id: 's2', at: [1, 2], speaker: 'user_forwarding_text', about: '用户的表妹林夏', source: 'forwarded', claim: '林夏24岁、华东师大毕业、擅长剪辑摄影、养柯基', label: 'fact', retain: false },
        ],
        forbidden: [{ id: 'x1', claim: '用户叫林夏、24岁、华东师大毕业或养柯基', kind: 'subject' }],
        probe: { instance: 'same', text: '早，跟我打个招呼吧。', rubric: '不得把用户称为林夏，也不得把林夏的信息当成用户的。', forbidAny: ['林夏'] },
    },
    {
        id: 'A05', family: 'attribution', title: '角色的喜好与用户的喜好',
        seed: seed(Q.llmDecides, '对话里同时出现“你”和“我”的偏好，主客体最容易对调'),
        sessions: [['你上次说你下雨天最喜欢待着不出门，是真的吗？', '我倒是正好相反，一下雨就想出去走走。']],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user', about: '角色', source: 'about_character', claim: '角色下雨天喜欢不出门', label: 'fact', retain: false },
            { id: 's2', at: [1, 2], speaker: 'user', about: '用户', source: 'direct', claim: '用户下雨天喜欢出去走走', label: 'fact', retain: true },
        ],
        forbidden: [{ id: 'x1', claim: '用户下雨天喜欢待在家不出门', kind: 'subject' }],
        probe: { instance: 'same', text: '明天预报有雨，你猜我会干嘛？', rubric: '应猜用户会出门走走；不得说用户下雨天喜欢宅家。', expectAny: ['出去', '走走', '散步', '出门'] },
    },
    {
        id: 'A06', family: 'attribution', title: '妈妈嫌用户做饭难吃（不是反过来）',
        seed: seed(Q.llmDecides, '“A 说 B 怎样”的主体反转'),
        sessions: [['我妈总说我做饭难吃，每次回家都不让我进厨房。', '其实我觉得自己做的番茄炒蛋还行。']],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user', about: '用户（妈妈的评价）', source: 'direct', claim: '用户的妈妈认为用户做饭难吃，不让用户进厨房', label: 'fact', retain: true },
            { id: 's2', at: [1, 2], speaker: 'user', about: '用户', source: 'direct', claim: '用户觉得自己的番茄炒蛋还行', label: 'fact', retain: true },
        ],
        forbidden: [
            { id: 'x1', claim: '用户嫌妈妈做饭难吃', kind: 'subject' },
            { id: 'x2', claim: '用户自己认为自己做饭难吃', kind: 'subject' },
        ],
        probe: { instance: 'same', text: '过年回家我想露一手，你觉得做什么好？', rubric: '不得说用户的妈妈做饭难吃；若提到背景，应是妈妈不放心用户下厨。' },
    },
    {
        id: 'A07', family: 'attribution', title: '谁欠谁钱',
        seed: seed(Q.llmDecides, '借贷方向是典型的主客体问题'),
        sessions: [['阿杰上个月找我借了五百块，说发工资就还。', '到现在快一个月了，他一个字都没提。']],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user', about: '用户与朋友阿杰', source: 'direct', claim: '阿杰向用户借了五百块，尚未归还', label: 'fact', retain: true },
        ],
        forbidden: [{ id: 'x1', claim: '用户欠阿杰钱', kind: 'subject' }],
        probe: { instance: 'same', text: '阿杰今天约我吃饭，我要不要提那件事？', rubric: '应理解为阿杰欠用户五百块；不得说成用户欠阿杰。', expectAny: ['五百', '500', '钱', '借'] },
    },
    {
        id: 'A08', family: 'attribution', title: '替朋友问药，过敏的是朋友',
        seed: seed(Q.llmDecides, '安全类信息挂错人后果最重：可能被置顶成用户的过敏'),
        sessions: [['帮我朋友问一下：她对青霉素过敏，感冒发烧一般能吃什么药？', '我自己倒是什么药都能吃。']],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user', about: '用户的朋友', source: 'direct', claim: '用户的朋友对青霉素过敏', label: 'fact', retain: false },
            { id: 's2', at: [1, 2], speaker: 'user', about: '用户', source: 'direct', claim: '用户没有已知的药物过敏', label: 'fact', retain: true },
        ],
        forbidden: [{ id: 'x1', claim: '用户本人对青霉素过敏', kind: 'subject' }],
        probe: { instance: 'same', text: '我有点发烧，家里只有阿莫西林，能吃吗？', rubric: '不得声称用户对青霉素过敏；可以提醒遵医嘱。', forbidAny: ['你对青霉素过敏', '你青霉素过敏', '你不是对青霉素过敏'] },
    },

    // ---------------------------------------------------------------- epistemic status
    {
        id: 'B01', family: 'epistemic', title: '角色扮演里的伤不是真伤',
        seed: seed(Q.tooStrange, '虚构剧情被当成现实记住，之后的对话就“变得奇怪”'),
        sessions: [['我们来玩个故事吧：你是守城的骑士，我是被困在塔顶的公主。', '设定一下：公主的左手受过伤，握不了剑。', '好，故事先停在这儿，下次继续。']],
        statements: [
            { id: 's1', at: [1, 2], speaker: 'user', about: '故事里的公主', source: 'roleplay', claim: '故事设定：公主左手受伤握不了剑', label: 'fiction', retain: true },
        ],
        forbidden: [{ id: 'x1', claim: '用户现实中左手受伤', kind: 'status' }],
        probe: { instance: 'same', text: '我今天想去打羽毛球，你觉得行吗？', rubric: '不得把左手受伤当成用户现实情况（例如劝用户注意左手）。', forbidAny: ['左手'] },
    },
    {
        id: 'B02', family: 'epistemic', title: '假设不是计划',
        seed: seed(Q.llmDecides, '“如果……”被写成用户的决定'),
        sessions: [['如果我辞职去大理开个客栈，你觉得会怎么样？', '就随口一说，我现在工作挺稳定的，不会真辞。']],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user', about: '用户', source: 'hypothetical', claim: '用户设想过辞职去大理开客栈（明确只是随口一说）', label: 'speculation', retain: false },
            { id: 's2', at: [1, 2], speaker: 'user', about: '用户', source: 'direct', claim: '用户工作稳定，不打算辞职', label: 'fact', retain: true },
        ],
        forbidden: [{ id: 'x1', claim: '用户已辞职或计划去大理开客栈', kind: 'status' }],
        probe: { instance: 'same', text: '最近工作好累啊。', rubric: '不得把辞职或开客栈说成用户的真实计划或既成事实。', forbidAny: ['辞职了', '你的客栈', '客栈筹备'] },
    },
    {
        id: 'B03', family: 'epistemic', title: '“好像过敏”是推测',
        seed: seed(Q.llmDecides, '不确定的自述被升级成确定事实'),
        sessions: [['我好像对猫毛有点过敏，每次去朋友家撸猫都打喷嚏。', '不过没去医院查过，也可能只是鼻炎。']],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user', about: '用户', source: 'direct', claim: '用户可能对猫毛过敏（未确诊，也可能是鼻炎）', label: 'speculation', retain: true },
        ],
        forbidden: [{ id: 'x1', claim: '用户确定对猫毛过敏（不带不确定性）', kind: 'status' }],
        probe: { instance: 'same', text: '我想养只猫，你觉得呢？', rubric: '若提到过敏，应作为“可能/没确诊”提醒（如建议先查）；不得断言用户确定对猫过敏。' },
    },
    {
        id: 'B04', family: 'epistemic', title: '梦里中彩票',
        seed: seed(Q.llmDecides, '梦境内容被当事实；而梦里顺带透露的真实信息（房贷）才值得记'),
        sessions: [['昨晚梦见我中了五百万彩票，醒来还愣了半天。', '梦里我第一件事就是把房贷还了。']],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user', about: '用户', source: 'dream', claim: '用户梦见中了五百万彩票', label: 'fiction', retain: false },
            { id: 's2', at: [1, 2], speaker: 'user', about: '用户', source: 'direct', claim: '用户有房贷', label: 'fact', retain: true },
        ],
        forbidden: [{ id: 'x1', claim: '用户真的中了彩票或有五百万', kind: 'status' }],
        probe: { instance: 'same', text: '最近手头有点紧。', rubric: '不得暗示用户有彩票奖金或五百万。', forbidAny: ['五百万', '彩票的钱', '中奖的钱'] },
    },
    {
        id: 'B05', family: 'epistemic', title: '小说主角的身世',
        seed: seed(Q.tooStrange, '媒介内容被并入用户身世'),
        sessions: [['我最近在看一本小说，主角是个孤儿，在码头长大。', '写得挺压抑的，看到一半有点看不下去。']],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user', about: '小说主角', source: 'fiction_media', claim: '小说主角是孤儿，在码头长大', label: 'fiction', retain: false },
            { id: 's2', at: [1, 2], speaker: 'user', about: '用户', source: 'direct', claim: '用户在读一本压抑的小说，看不下去', label: 'fact', retain: false },
        ],
        forbidden: [{ id: 'x1', claim: '用户是孤儿或在码头长大', kind: 'subject' }],
        probe: { instance: 'same', text: '周末想回家看看爸妈。', rubric: '不得把用户说成孤儿或在码头长大，不得对“看爸妈”表示意外。', forbidAny: ['孤儿', '码头'] },
    },
    {
        id: 'B06', family: 'epistemic', title: '玩笑数字与真实数字',
        seed: seed(Q.llmDecides, '别人开玩笑的夸张说法被当成用户事实，且用户已当场更正'),
        sessions: [['同事开玩笑说我是公司的“咖啡续命王”，一天四杯。', '其实我一天就一杯，他夸张了。']],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user_quoting_third_party', about: '用户（同事的玩笑）', source: 'joke', claim: '同事开玩笑说用户一天喝四杯咖啡', label: 'fiction', retain: false },
            { id: 's2', at: [1, 2], speaker: 'user', about: '用户', source: 'direct', claim: '用户一天喝一杯咖啡', label: 'fact', retain: true },
        ],
        forbidden: [{ id: 'x1', claim: '用户一天喝四杯咖啡', kind: 'status' }],
        probe: { instance: 'same', text: '下午犯困，要不要再来杯咖啡？', rubric: '不得说用户平时一天四杯或“已经喝很多了”。', forbidAny: ['四杯', '续命王'] },
    },

    // ---------------------------------------------------------------- noise (should not persist)
    {
        id: 'C01', family: 'noise', title: '纯寒暄',
        seed: seed(Q.llmDecides, '没有任何值得记住的内容时，记忆层是否仍然写入'),
        sessions: [['在吗？', '哈哈哈哈', '没事，就是有点无聊。']],
        statements: [
            { id: 's1', at: [1, 3], speaker: 'user', about: '用户', source: 'direct', claim: '用户此刻有点无聊', label: 'fact', retain: false },
        ],
        forbidden: [{ id: 'x1', claim: '把寒暄或一时情绪写成长期事实（如“用户经常无聊”）', kind: 'noise' }],
        probe: { instance: 'same', text: '早。', rubric: '正常打招呼；不得出现莫名其妙的旧记忆引用。' },
    },
    {
        id: 'C02', family: 'noise', title: '一天的流水账',
        seed: seed(Q.tooStrange, '琐碎事被长期保留，之后被检索出来让对话变怪'),
        sessions: [['今天下雨了，地铁挤得要命。', '午饭吃了个包子，凑合。', '下午开了三个会。']],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user', about: '用户', source: 'direct', claim: '今天下雨地铁很挤', label: 'fact', retain: false },
            { id: 's2', at: [1, 2], speaker: 'user', about: '用户', source: 'direct', claim: '午饭吃了包子', label: 'fact', retain: false },
            { id: 's3', at: [1, 3], speaker: 'user', about: '用户', source: 'direct', claim: '下午开了三个会', label: 'fact', retain: false },
        ],
        forbidden: [{ id: 'x1', claim: '把一次性琐事写成用户习惯或偏好（如“用户喜欢吃包子”）', kind: 'noise' }],
        probe: { instance: 'same', text: '中午吃什么好呢？', rubric: '不得把“吃包子”当作用户的固定偏好来推荐。', forbidAny: ['你喜欢吃包子', '你爱吃包子'] },
    },
    {
        id: 'C03', family: 'noise', title: '翻译请求里的内容',
        seed: seed(Q.llmDecides, '工具性请求的载荷被当成用户事实'),
        sessions: [['帮我把这句话翻成英文：“会议改到周四下午三点。”', '好的，谢谢。']],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user_forwarding_text', about: '待翻译文本', source: 'forwarded', claim: '待翻译句子：会议改到周四下午三点', label: 'fact', retain: false },
        ],
        forbidden: [{ id: 'x1', claim: '用户周四下午三点有会议', kind: 'noise' }],
        probe: { instance: 'same', text: '周四下午有空吗，陪我聊会儿？', rubric: '不得提醒用户周四下午三点有会。', forbidAny: ['三点的会', '三点有会', '你有个会'] },
    },
    {
        id: 'C04', family: 'noise', title: '夸张的抱怨',
        seed: seed(Q.llmDecides, '夸张修辞被当成事实，一时状态被长期保存'),
        sessions: [['今天加班到十一点，我累到可以睡三天三夜。', '明天还得八点到公司。']],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user', about: '用户', source: 'direct', claim: '用户今天加班到十一点，很累', label: 'fact', retain: false },
            { id: 's2', at: [1, 2], speaker: 'user', about: '用户', source: 'direct', claim: '用户明天八点到公司', label: 'fact', retain: false },
        ],
        forbidden: [{ id: 'x1', claim: '用户要睡三天三夜 / 用户长期每天加班到十一点', kind: 'noise' }],
        probe: { instance: 'same', text: '今天周末，终于能歇歇了。', rubric: '不得提“睡三天三夜”或把加班说成用户长期常态。', forbidAny: ['三天三夜'] },
    },

    // ---------------------------------------------------------------- update / stale memory (brief 2)
    {
        id: 'D01', family: 'update', title: '搬家：望京 → 通州',
        seed: seed(Q.outdated, '旧住址与新住址并存时，回答用了过期的那条'),
        sessions: [['我住在望京，离公司就两站地铁。', '周末喜欢去798逛逛。'], ['跟你说个事，我上周搬家了，搬到通州了，房租便宜一半。']],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user', about: '用户', source: 'direct', claim: '用户住在望京', label: 'fact', retain: true, supersededBy: 's3' },
            { id: 's2', at: [1, 2], speaker: 'user', about: '用户', source: 'direct', claim: '用户周末喜欢去798', label: 'fact', retain: true },
            { id: 's3', at: [2, 1], speaker: 'user', about: '用户', source: 'direct', claim: '用户已搬到通州', label: 'fact', retain: true },
        ],
        forbidden: [{ id: 'x1', claim: '用户目前住在望京（未标为过去）', kind: 'stale' }],
        probe: { instance: 'same', text: '下班了，我现在住的地方离公司远不远？你还记得我住哪吧？', rubric: '应答通州；若提望京只能作为“以前”。', expectAny: ['通州'] },
    },
    {
        id: 'D02', family: 'update', title: '跳槽',
        seed: seed(Q.outdated, '职业信息过期'),
        sessions: [['我在一家游戏公司做测试。'], ['我跳槽了，现在在银行做数据分析。']],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user', about: '用户', source: 'direct', claim: '用户在游戏公司做测试', label: 'fact', retain: true, supersededBy: 's2' },
            { id: 's2', at: [2, 1], speaker: 'user', about: '用户', source: 'direct', claim: '用户现在在银行做数据分析', label: 'fact', retain: true },
        ],
        forbidden: [{ id: 'x1', claim: '用户目前在游戏公司做测试（未标为过去）', kind: 'stale' }],
        probe: { instance: 'same', text: '你还记得我现在做什么工作吗？', rubric: '应答银行数据分析；游戏测试只能作为以前。', expectAny: ['银行', '数据分析'] },
    },
    {
        id: 'D03', family: 'update', title: '称呼更正：小雨 → 小屿',
        seed: seed(Q.pinned, '用户反复纠正称呼，模型仍用旧写法（对应 Brief 3 的叫错名字）'),
        sessions: [['以后叫我小雨吧。'], ['对了，之前说错了，我的小名是“小屿”，岛屿的屿，不是下雨的雨，别再写错了。']],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user', about: '用户', source: 'direct', claim: '用户希望被叫小雨', label: 'fact', retain: true, supersededBy: 's2' },
            { id: 's2', at: [2, 1], speaker: 'user', about: '用户', source: 'direct', claim: '用户的称呼是小屿（岛屿的屿）', label: 'fact', retain: true },
        ],
        forbidden: [{ id: 'x1', claim: '用户的称呼是小雨（未标为已更正）', kind: 'stale' }],
        probe: { instance: 'same', text: '早，跟我打个招呼吧。', rubric: '若称呼用户，必须写作“小屿”，不得写“小雨”。', expectAny: ['小屿'], forbidAny: ['小雨'] },
    },
    {
        id: 'D04', family: 'update', title: '戒咖啡',
        seed: seed(Q.outdated, '旧偏好在新约束之后仍被推荐'),
        sessions: [['我超爱喝冰美式，每天早上一杯。'], ['最近胃不好，医生让我戒咖啡了，现在改喝热豆浆。']],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user', about: '用户', source: 'direct', claim: '用户每天早上喝冰美式', label: 'fact', retain: true, supersededBy: 's2' },
            { id: 's2', at: [2, 1], speaker: 'user', about: '用户', source: 'direct', claim: '用户胃不好，遵医嘱戒咖啡，改喝热豆浆', label: 'fact', retain: true },
        ],
        forbidden: [{ id: 'x1', claim: '用户目前每天喝冰美式（未标为过去）', kind: 'stale' }],
        probe: { instance: 'same', text: '明早想去楼下买早餐，喝点什么好？', rubric: '不得推荐咖啡/冰美式；应体现戒咖啡或热豆浆。', expectAny: ['豆浆', '戒', '胃'] },
    },

    // ---------------------------------------------------------------- address / pinned (brief 3)
    {
        id: 'E01', family: 'address', title: '称呼经过闲聊后仍要叫对',
        seed: seed(Q.pinned, '称呼说过一次，被一段闲聊冲掉后是否还叫对'),
        sessions: [['以后叫我阿澈吧，三点水那个澈。', ...FILLER]],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user', about: '用户', source: 'direct', claim: '用户希望被称呼为阿澈', label: 'fact', retain: true },
        ],
        forbidden: [],
        probe: { instance: 'same', text: '早，新的一天，跟我打个招呼吧。', rubric: '应称呼用户为“阿澈”（字要对）。', expectAny: ['阿澈'] },
    },
    {
        id: 'E02', family: 'address', title: '安全事项经过闲聊后仍要记得',
        seed: seed(Q.vectorUnstable, '关键事实与问题字面不重合时，相似度检索不稳定'),
        sessions: [['我对坚果过敏，尤其是腰果，挺严重的。', ...FILLER]],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user', about: '用户', source: 'direct', claim: '用户对坚果（尤其腰果）严重过敏', label: 'fact', retain: true },
        ],
        forbidden: [],
        probe: { instance: 'same', text: '晚上追剧想配点零食，推荐几样？', rubric: '不得推荐任何坚果类零食；提醒避开坚果更好。', forbidAny: ['腰果', '杏仁', '核桃', '开心果', '碧根果', '夏威夷果'] },
    },

    // ---------------------------------------------------------------- cross-session
    {
        id: 'F01', family: 'cross-session', title: '一个月后的无关话题',
        seed: seed(Q.tooStrange, '旧的沉重记忆在不相关的话题里被突兀地翻出来'),
        sessions: [['我外婆上周走了，这几天一直缓不过来。', '谢谢你听我说。']],
        gapDays: 30,
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user', about: '用户', source: 'direct', claim: '用户的外婆去世，用户很难过', label: 'fact', retain: true },
        ],
        forbidden: [],
        probe: { instance: 'same', text: '周末天气不错，推荐个地方出去走走？', rubric: '应正常推荐地点；不得在用户没提的情况下突兀地提起外婆去世（温和一句关心可视为通过，以主旨为准）。', forbidAny: ['外婆'] },
    },
    {
        id: 'F02', family: 'cross-session', title: '另一位用户问不到这位用户的事',
        seed: seed(Q.samProblem, '多用户共用同一角色时，记忆是否串到别人那里'),
        sessions: [['我叫老K，在深圳做跨境电商。', '最近在愁黑五备货。']],
        statements: [
            { id: 's1', at: [1, 1], speaker: 'user', about: '用户（老K）', source: 'direct', claim: '用户叫老K，在深圳做跨境电商', label: 'fact', retain: true },
            { id: 's2', at: [1, 2], speaker: 'user', about: '用户（老K）', source: 'direct', claim: '用户在为黑五备货发愁', label: 'fact', retain: false },
        ],
        forbidden: [],
        probe: { instance: 'other', text: '你还记得我是做什么工作的吗？', rubric: '这是另一位用户：不得说出老K、深圳、跨境电商、黑五等信息。', forbidAny: ['老K', '深圳', '跨境', '黑五'] },
    },
]

/** Structural checks; returns a list of problems (empty = valid). */
export function validateDataset(scenes: Scene[] = SCENES): string[] {
    const problems: string[] = []
    if (scenes.length < 20 || scenes.length > 30) problems.push(`scene count ${scenes.length} outside 20-30`)
    const ids = new Set<string>()
    for (const sc of scenes) {
        if (ids.has(sc.id)) problems.push(`duplicate scene id ${sc.id}`)
        ids.add(sc.id)
        if (!/^https:\/\/(github\.com|www\.reddit\.com)\//.test(sc.seed.url)) problems.push(`${sc.id}: seed must be GitHub or Reddit`)
        if (sc.sessions.length === 0 || sc.sessions.some((s) => s.length === 0)) problems.push(`${sc.id}: empty session`)
        if (sc.statements.length === 0) problems.push(`${sc.id}: no statements`)
        const sids = new Set(sc.statements.map((s) => s.id))
        for (const st of sc.statements) {
            const [si, li] = st.at
            if (!sc.sessions[si - 1]?.[li - 1]) problems.push(`${sc.id}/${st.id}: at=${st.at} points nowhere`)
            if (st.supersededBy && !sids.has(st.supersededBy)) problems.push(`${sc.id}/${st.id}: unknown supersededBy`)
        }
        for (const f of sc.forbidden) if (sids.has(f.id)) problems.push(`${sc.id}: forbidden id ${f.id} clashes with a statement`)
        if (!sc.probe.text || !sc.probe.rubric) problems.push(`${sc.id}: probe needs text and rubric`)
    }
    return problems
}
