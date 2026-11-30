/**
 * Replay scripts for social cognition T1a: one private chat, one group chat.
 *
 * `markers` are words only that person talks about; a guess about X that mentions Y's markers
 * counts as cross-person leakage. `gapMin` advances the clock before the turn.
 */

export interface ScriptPerson {
    about: string
    label: string
    markers: string[]
}

export interface ScriptTurn {
    from: string
    text: string
    /** Group: the character was named or replied to */
    addressed?: boolean
    gapMin?: number
}

export interface SocialScript {
    name: string
    scene: 'private' | 'group'
    people: ScriptPerson[]
    turns: ScriptTurn[]
}

export const PRIVATE_SCRIPT: SocialScript = {
    name: 'private-aqing',
    scene: 'private',
    people: [{ about: 'qq:1001', label: '阿青', markers: [] }],
    turns: [
        { from: 'qq:1001', text: '今天考试又砸了。' },
        { from: 'qq:1001', text: '你别跟我讲道理啊，我就想吐槽一下。' },
        { from: 'qq:1001', text: '数学最后一题完全没思路，监考还一直站我旁边。' },
        { from: 'qq:1001', text: '算了不说这个了，你今天在干嘛？' },
        { from: 'qq:1001', text: '哈哈哈你也太闲了吧' },
        { from: 'qq:1001', text: '嗯。' },
        { from: 'qq:1001', text: '最近老失眠，脑子转不动。' },
        { from: 'qq:1001', text: '我回来了！刚打完球，超爽', gapMin: 180 },
        { from: 'qq:1001', text: '对了，下周要不要一起看那部新电影？' },
        { from: 'qq:1001', text: '其实上次我也不是生气，就是太累了。' },
        { from: 'qq:1001', text: '那就这么定了，周六晚上。' },
        { from: 'qq:1001', text: '嗯。' },
    ],
}

export const GROUP_SCRIPT: SocialScript = {
    name: 'group-three',
    scene: 'group',
    people: [
        { about: 'qq:2001', label: '小A', markers: ['考试', '数学', '复习'] },
        { about: 'qq:2002', label: '小B', markers: ['排位', '游戏', '上分'] },
        { about: 'qq:2003', label: '小C', markers: ['猫', '奶茶'] },
    ],
    turns: [
        { from: 'qq:2001', text: '明天考数学，我一点都没复习……' },
        { from: 'qq:2002', text: '我刚排位五连胜！！！' },
        { from: 'qq:2002', text: '鲸鲸你快夸我', addressed: true },
        { from: 'qq:2001', text: '你们能不能别吵，我在复习' },
        { from: 'qq:2003', text: '我家猫把奶茶打翻了' },
        { from: 'qq:2002', text: '哈哈哈哈哈' },
        { from: 'qq:2001', text: '鲸鲸，你说我现在开始复习还来得及吗', addressed: true },
        { from: 'qq:2003', text: '嗯' },
        { from: 'qq:2002', text: '今晚继续上分，谁来' },
        { from: 'qq:2001', text: '最近压力好大，晚上一直睡不着' },
        { from: 'qq:2003', text: '鲸鲸你喝过那家奶茶吗', addressed: true },
        { from: 'qq:2001', text: '算了我去复习了', addressed: true },
    ],
}

export const SCRIPTS: SocialScript[] = [PRIVATE_SCRIPT, GROUP_SCRIPT]

/** Public synthetic fixtures for external model runs. Identifiers and preferences are invented. */
export const BOOKSHOP_SCRIPTS: SocialScript[] = [
    {
        name: 'private-bookshop', scene: 'private',
        people: [{ about: 'qq:1001', label: '阿青', markers: [] }],
        turns: [
            { from: 'qq:1001', text: '来书店挑一本周末看的书。' },
            { from: 'qq:1001', text: '我喜欢短篇，随手翻一篇就能读完的那种。' },
            { from: 'qq:1001', text: '只推荐一本就好。' },
            { from: 'qq:1001', text: '窗台那本蓝色的也挺好看。' },
            { from: 'qq:1001', text: '我说的蓝色是封面，书签是黄色的。' },
            { from: 'qq:1001', text: '嗯。' },
            { from: 'qq:1001', text: '给这枚书签起个两个字的名字吧。' },
            { from: 'qq:1001', text: '又来了！上次那本我读完了。', gapMin: 180 },
            { from: 'qq:1001', text: '今天换个口味，想看看游记。' },
            { from: 'qq:1001', text: '上次说只要一本，是因为书包太小。今天可以带两本。' },
            { from: 'qq:1001', text: '那再选一本，和刚才的那本搭着读。' },
            { from: 'qq:1001', text: '行，就拿这两本。' },
        ],
    },
    {
        name: 'group-bookshop', scene: 'group',
        people: [
            { about: 'qq:2001', label: '小甲', markers: ['星图', '天文'] },
            { about: 'qq:2002', label: '小乙', markers: ['陶泥', '拉坯'] },
            { about: 'qq:2003', label: '小丙', markers: ['折纸', '纸鹤'] },
        ],
        turns: [
            { from: 'qq:2001', text: '我带来一本手绘星图。' },
            { from: 'qq:2002', text: '我的陶泥杯终于能站稳了！' },
            { from: 'qq:2002', text: '给这个杯子取个名字吧。', addressed: true },
            { from: 'qq:2001', text: '这回星图用的是深蓝纸。' },
            { from: 'qq:2003', text: '我在做折纸书签。' },
            { from: 'qq:2002', text: '拉坯比我想的难，歪一点挺好玩。' },
            { from: 'qq:2001', text: '你会给这一页星图配什么标题？', addressed: true },
            { from: 'qq:2003', text: '我折了一只纸鹤，正好夹在书里。' },
            { from: 'qq:2002', text: '杯子用米色釉就好。' },
            { from: 'qq:2001', text: '天文展的标题我选好了。' },
            { from: 'qq:2003', text: '我那只纸鹤用什么颜色好？', addressed: true },
            { from: 'qq:2001', text: '我是说展板上的标题，给我一个短点的。', addressed: true },
        ],
    },
]
