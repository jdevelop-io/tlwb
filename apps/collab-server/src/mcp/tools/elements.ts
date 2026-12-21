import {
  type BoardElement,
  ELEMENT_LIMITS,
  getElementBounds,
} from '@tlwb/engine'
import { z } from 'zod'
import type { AgentPresence } from '../agent-client'

// The engine's own bounds (`ELEMENT_LIMITS`), repeated here so an agent
// gets a schema error naming the field instead of a refused batch.
const L = ELEMENT_LIMITS
const coordinate = z.number().min(-L.coordinate).max(L.coordinate)
const size = z.number().min(-L.size).max(L.size)
const elementId = z.string().min(1).max(L.id)
const color = z.string().max(L.color)

const point = z.object({ x: coordinate, y: coordinate })
const binding = z.object({ elementId }).nullable()

const style = {
  angle: z.number().min(-L.angle).max(L.angle).optional().describe('Radians'),
  strokeColor: color.optional(),
  fillColor: color.nullable().optional(),
  strokeWidth: z.number().min(0).max(L.strokeWidth).optional(),
  strokeStyle: z.enum(['solid', 'dashed']).optional(),
  sketchiness: z
    .number()
    .min(0)
    .max(L.sketchiness)
    .optional()
    .describe('0 clean, 1 hand-drawn, 2 rough'),
  opacity: z.number().min(0).max(1).optional().describe('0 to 1'),
  groupId: z.string().max(L.id).nullable().optional(),
}

const box = {
  id: elementId
    .optional()
    .describe(
      'Optional: set it to bind an arrow to this element in the same batch',
    ),
  x: coordinate,
  y: coordinate,
  width: size,
  height: size,
  ...style,
}

const textProps = {
  fontSize: z.number().positive().max(L.fontSize).optional(),
  fontFamily: z.enum(['hand', 'ui']).optional(),
  textAlign: z.enum(['left', 'center', 'right']).optional(),
  containerId: z.string().max(L.id).nullable().optional(),
}

// Bounds on a single element's own shape, distinct from `mcpMaxBatch`
// (the number of elements per call): well beyond a hand-drawn stroke or
// a whiteboard note, but short of one element amplifying a
// request that already passed the body size limit into pathological
// engine and Yjs work.
export const MAX_POINTS_PER_ELEMENT = 5_000
export const MAX_TEXT_LENGTH = 20_000

const points = z
  .array(point)
  .max(MAX_POINTS_PER_ELEMENT)
  .describe('Relative to x and y, in world units')
const text = z.string().max(MAX_TEXT_LENGTH)

/**
 * The engine's element variants with a required core and optional style;
 * `createElement` fills the rest. `image` is accepted here so the tool
 * can refuse it with its own message instead of a schema error.
 */
export const elementInput = z.discriminatedUnion('type', [
  z.object({ type: z.literal('rectangle'), ...box }),
  z.object({ type: z.literal('ellipse'), ...box }),
  z.object({ type: z.literal('diamond'), ...box }),
  z.object({ type: z.literal('line'), ...box, points }),
  z.object({
    type: z.literal('arrow'),
    ...box,
    points,
    startBinding: binding.optional(),
    endBinding: binding.optional(),
  }),
  z.object({ type: z.literal('draw'), ...box, points }),
  z.object({
    type: z.literal('text'),
    ...box,
    text,
    ...textProps,
  }),
  z.object({ type: z.literal('image'), ...box }),
])
export type ElementInput = z.infer<typeof elementInput>

export const elementPatch = z.object({
  id: elementId,
  x: coordinate.optional(),
  y: coordinate.optional(),
  width: size.optional(),
  height: size.optional(),
  ...style,
  points: points.optional(),
  startBinding: binding.optional(),
  endBinding: binding.optional(),
  text: text.optional(),
  ...textProps,
})
export type ElementPatch = z.infer<typeof elementPatch>

export function elementInputSchema(maxBatch: number) {
  return z.array(elementInput).min(1).max(maxBatch)
}

export function elementPatchSchema(maxBatch: number) {
  return z.array(elementPatch).min(1).max(maxBatch)
}

export function idsSchema(maxBatch: number) {
  return z.array(elementId).min(1).max(maxBatch)
}

export const agentNameParam = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .optional()
  .describe('Name shown on the agent avatar; defaults to "Agent"')

/** Cursor on the last touched element, selection on all of them. */
export function presenceFor(
  touched: readonly BoardElement[],
  name: string | undefined,
): AgentPresence {
  const last = touched.at(-1)
  const cursor = last
    ? (() => {
        const bounds = getElementBounds(last)
        return {
          x: bounds.x + bounds.width / 2,
          y: bounds.y + bounds.height / 2,
        }
      })()
    : null
  return {
    name: name ?? 'Agent',
    cursor,
    selectedIds: touched.map((element) => element.id),
  }
}
