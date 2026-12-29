import type { Unused } from './types-only.ts'
import value from './value.cts'

export function twice(input: number): number {
  return input * 2
}

export const answer: number = twice(value)
