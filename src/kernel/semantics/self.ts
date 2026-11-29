/**
 * Self · 我是谁？
 *
 * 两层，权限不同：
 *   persona    只读人格（来自 Template，深冻结）。只有 `profile:write` 的管理操作能整体替换。
 *   condition  会变的身心状况（心情、活动、精力），经 `dynamic.*` 提议写入。
 *
 * Learned interests and self-beliefs are derived from versioned Ledger rulings.
 */

import type { Activity, CharacterDynamicState, CharacterProfile, Mood } from '../types.ts'
import type { SelfEvolution } from './self-evolution.ts'

export interface SelfCondition {
  mood: Mood
  activity: Activity
  energy: number
}

export class SelfSlot {
    readonly evolution: SelfEvolution | null
  #persona: () => Readonly<CharacterProfile>
  #dynamic: () => CharacterDynamicState

  constructor(persona: () => Readonly<CharacterProfile>, dynamic: () => CharacterDynamicState, evolution: SelfEvolution | null = null) {
    this.evolution = evolution
    this.#persona = persona
    this.#dynamic = dynamic
  }

  get persona(): Readonly<CharacterProfile> {
    return this.#persona()
  }

  condition(): SelfCondition {
    const d = this.#dynamic()
    return { mood: { ...d.mood }, activity: { ...d.activity }, energy: d.energy }
  }
}
