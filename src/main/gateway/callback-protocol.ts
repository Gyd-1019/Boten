import { z } from 'zod'

export const progressSchema = z.object({
  milestone: z.string().trim().min(1).max(200),
  percent: z.number().min(0).max(100).nullable().default(null),
  message: z.string().max(4000).default('')
}).strict()
export const askSchema = z.object({ question: z.string().trim().min(1).max(4000) }).strict()
export const resultSchema = z.object({
  summary: z.string().max(12000),
  discoveries: z.array(z.string().max(2000)).max(50).default([]),
  unresolvedRisks: z.array(z.string().max(2000)).max(50).default([]),
  costUsd: z.number().nonnegative().nullable().default(null),
  sessionId: z.string().max(300).nullable().default(null)
}).strict()
export const escalationSchema = z.object({ reason: z.string().trim().min(1).max(4000) }).strict()

export const callbackRequestSchema = z.discriminatedUnion('type', [
  progressSchema.extend({ type: z.literal('progress') }),
  askSchema.extend({ type: z.literal('ask') }),
  resultSchema.extend({ type: z.literal('result') }),
  escalationSchema.extend({ type: z.literal('escalate') })
])

export const socketEventSchema = z.discriminatedUnion('type', [
  progressSchema.extend({ type: z.literal('progress') }),
  resultSchema.extend({ type: z.literal('result') }),
  escalationSchema.extend({ type: z.literal('escalate') })
])
