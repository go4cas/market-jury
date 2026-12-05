import { describe, it, expect } from 'vitest'
import { undecidedNotes } from '../../src/components/TradeMasterNotice.js'

describe('Traders who could not decide', () => {
  const expired = 'Your API key has expired. Create a new API key to continue.'

  it('groups Traders with the same reason and says how long it has gone on', () => {
    expect(undecidedNotes([
      { trader: 'GPT daily', since: '2026-12-01', evenings: 4, error: expired },
      { trader: 'GPT weekly', since: '2026-12-04', evenings: 1, error: expired },
    ])).toEqual([{ who: "GPT daily (since Tue 1 Dec, 4 evenings) and GPT weekly (Fri 4 Dec) couldn't decide, so they held.", reason: expired, keyRefused: true }])
  })

  it('keeps other reasons apart and shortens a long one', () => {
    const notes = undecidedNotes([
      { trader: 'Gemini daily', since: '2026-12-04', evenings: 1, error: 'x'.repeat(400) },
      { trader: 'GPT daily', since: '2026-12-01', evenings: 4, error: expired },
    ])
    expect(notes.map((n) => n.who)).toEqual(["Gemini daily (Fri 4 Dec) couldn't decide, so it held.", "GPT daily (since Tue 1 Dec, 4 evenings) couldn't decide, so it held."])
    expect(notes[0].reason).toHaveLength(180)
    expect(notes[0].keyRefused).toBe(false)
  })
})
