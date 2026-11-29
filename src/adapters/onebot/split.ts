/**
 * Chat-style reply splitting for OneBot (QQ): each line becomes its own message, and a trailing
 * full stop is dropped, the way people type in QQ. Question and exclamation marks are kept.
 * Lines wrapped in a ``` fence stay together as one message (the fence itself is not sent),
 * so a poem, a list or a whole paragraph the person asked for can go out in one piece.
 */

export interface SplitReplyOptions {
  /** Most messages one reply becomes; the rest stays line by line in the last one (default 8) */
  maxParts?: number
}

export const DEFAULT_MAX_PARTS = 8
/** Hard ceiling so a runaway reply cannot flood a chat, whatever the config says */
export const MAX_PARTS_CEILING = 20

export function clampMaxParts(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_PARTS
  return Math.min(MAX_PARTS_CEILING, Math.max(1, Math.floor(value)))
}

/** Trailing Chinese/ASCII full stops (but not an ellipsis) are removed from each message. */
export function dropTrailingPeriod(text: string): string {
  if (/(…|\.\.\.)$/.test(text)) return text
  return text.replace(/[。.]+$/u, '').trimEnd()
}

const FENCE = /^\s*```/

export function splitReply(text: string, opts: SplitReplyOptions = {}): string[] {
  const parts: string[] = []
  let block: string[] | null = null
  for (const raw of text.split('\n')) {
    if (FENCE.test(raw)) {
      if (block) {
        const body = block.join('\n').replace(/^\n+|\s+$/g, '')
        if (body) parts.push(body)
        block = null
      } else {
        block = []
      }
      continue
    }
    if (block) {
      block.push(raw.trimEnd())
      continue
    }
    const line = dropTrailingPeriod(raw.trim())
    if (line) parts.push(line)
  }
  // An unclosed fence still keeps its lines together
  if (block) {
    const body = block.join('\n').replace(/^\n+|\s+$/g, '')
    if (body) parts.push(body)
  }
  const max = clampMaxParts(opts.maxParts)
  if (parts.length <= max) return parts
  // Extra parts keep their line breaks, so nothing is squashed into one line.
  return [...parts.slice(0, max - 1), parts.slice(max - 1).join('\n')]
}

/**
 * Fixed format rules for the reply model (trusted guidance, no user-derived text).
 * The model cannot see how its text is delivered, so tell it.
 */
export function replyFormatGuidance(maxParts: number): string[] {
  const max = clampMaxParts(maxParts)
  return [
    `回复会按行发送：每一行单独成为一条消息，一轮最多 ${max} 条，超出的行会挤进最后一条。`,
    '想让多行留在同一条消息里（诗、列表、对方要的一整段），就用 ``` 单独成行把它们包起来；包起来的符号不会发出去。',
    '对方明确要求某种发法（一字一条、整段发、分几条）时直接照做，不用先劝或解释。',
  ]
}
