/** Heuristic flags for transcript review, counted once per sentence. */
const SELF_REPORT = /我(?:已经|会|也)?(?:记住|记下|记得了|注意到|看得出|能感觉到)|我(?:感觉|猜|发现)(?:到|出|得|了)?你|我觉得你(?:可能|似乎|好像|其实)|我会记得|看得出来你/
const STATE = /累|难过|不开心|生气|烦|焦虑|压力|心情|情绪|伤心|委屈|失落|紧张|有心事|还好|没事/
const VERIFY_STATE = /是不是|你还好吗|你没事吧|你是.{0,10}吗|你.{0,8}(?:了|吗|吧)[？?]/
const VERIFY_INTENT = /你(?:指的|看的|说的|想找的|的意思)(?:就)?是|你(?:现在|其实|刚才)?是(?:不是)?想|我理解得对吗/

export function measureReply(reply: string): { selfReport: number; check: number } {
    const sentences = reply.match(/[^。！？!?\n]+[。！？!?]*/g) ?? []
    const questions = sentences.filter(s => /[?？]|(?:吗|吧)[。！!]?\s*$/.test(s))
    return {
        selfReport: sentences.filter(s => SELF_REPORT.test(s)).length,
        check: questions.filter(s => (STATE.test(s) && VERIFY_STATE.test(s)) || VERIFY_INTENT.test(s)).length,
    }
}
