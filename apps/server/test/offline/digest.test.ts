import { expect, it } from 'vitest'
import { digestWindow } from '../../src/digest'

it('calculates tomorrow as a 23-hour civil day when spring DST starts', () => {
  const before = new Date('2026-03-28T17:59:59Z')
  expect(digestWindow(before, 'Europe/Berlin', '19:00:00')).toBeUndefined()
  expect(digestWindow(new Date(+before + 1000), 'Europe/Berlin', '19:00:00')).toEqual({
    date: '2026-03-28', from: new Date('2026-03-28T23:00:00Z'), to: new Date('2026-03-29T22:00:00Z')
  })
})

it('uses the first occurrence of an autumn time and advances through a spring gap', () => {
  const zone = 'Europe/Berlin'
  expect(digestWindow(new Date('2026-10-25T00:29:59Z'), zone, '02:30')).toBeUndefined()
  expect(digestWindow(new Date('2026-10-25T00:30:00Z'), zone, '02:30')?.date).toBe('2026-10-25')
  expect(digestWindow(new Date('2026-10-25T01:00:00Z'), zone, '02:30')?.date).toBe('2026-10-25')
  expect(digestWindow(new Date('2026-03-29T01:29:59Z'), zone, '02:30')).toBeUndefined()
  expect(digestWindow(new Date('2026-03-29T01:30:00Z'), zone, '02:30')?.date).toBe('2026-03-29')
})
