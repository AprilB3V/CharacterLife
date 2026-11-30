/**
 * Shape of the Conduct scenario set. Behaviour is measured by experiments/conduct/baseline.ts,
 * not asserted here: stage A records the current behaviour, it does not judge it.
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { CATEGORY_QUOTA, SCENARIOS } from './scenarios.ts'

describe('Conduct · scenario set', () => {
    it('has 40 cases with the agreed split per category', () => {
        assert.equal(SCENARIOS.length, 40)
        for (const [category, quota] of Object.entries(CATEGORY_QUOTA)) {
            assert.equal(SCENARIOS.filter((s) => s.category === category).length, quota, category)
        }
    })

    it('ids are unique', () => {
        assert.equal(new Set(SCENARIOS.map((s) => s.id)).size, SCENARIOS.length)
    })

    it('every non-deterministic case says why it is not run offline', () => {
        for (const s of SCENARIOS) {
            if (s.kind === 'deterministic') assert.notEqual(s.probe.kind, 'none', `${s.id} is deterministic but has no probe`)
            else assert.equal(s.probe.kind, 'none', `${s.id} is ${s.kind} and must not be run as a unit test`)
        }
    })

    it('contains no real-looking QQ numbers', () => {
        for (const s of SCENARIOS) {
            for (const e of s.events) {
                assert.ok(e.from < 100000, `${s.id}: sender id looks real`)
                if (e.groupId !== undefined) assert.ok(e.groupId < 100000, `${s.id}: group id looks real`)
            }
        }
    })
})
