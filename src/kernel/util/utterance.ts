const FILLERS = new Set([
    '嗯', '嗯嗯', '嗯呢', '哦', '哦哦', '噢', '喔', '啊', '额', '呃', '行', '行吧', '好', '好的', '好吧', '可以', '对', '对对',
    '是', '是的', '哈', '哈哈', '哈哈哈', '哈哈哈哈', '嘿嘿', '呵呵', '笑死', '草', '6', '666', 'ok', 'okk', '在', '在吗', '收到', '懂', '懂了',
])

export function normalizeUtterance(line: string): string {
    return line.trim().replace(/[\s。.！!？?~～…,，、]+$/u, '').toLowerCase()
}

export function contentLength(line: string): number {
    return line.replace(/[\s\p{P}\p{S}]/gu, '').length
}

/** Match fillers and repeated lines without erasing meaningful numbers or words. */
export function isLowIncrement(line: string, recent: readonly string[] = []): boolean {
    const normalized = normalizeUtterance(line)
    return !normalized || FILLERS.has(normalized) || contentLength(normalized) <= 2 || recent.includes(normalized)
}
