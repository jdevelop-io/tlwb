import { z } from 'zod'
import type { BoardElement } from './element'

// zod 4 numbers reject NaN and infinities by default, which is the
// guard a trust boundary needs against a malformed remote element. A
// finite value can still be absurd: an ellipse 1e160 wide sends the
// sketch renderer into a loop that never ends, in every browser that
// opens the board, and a board stuck like that cannot even be opened
// to delete the element. Every number and string is therefore bounded,
// far beyond anything the editor or an agent produces.
export const ELEMENT_LIMITS = {
  /** World coordinates, and point offsets relative to them. */
  coordinate: 10_000_000,
  /** Width and height, either sign. */
  size: 1_000_000,
  angle: 1_000,
  strokeWidth: 100,
  sketchiness: 10,
  fontSize: 1_000,
  points: 10_000,
  text: 20_000,
  id: 128,
  index: 1_024,
  color: 64,
} as const

const L = ELEMENT_LIMITS
const coordinate = z.number().min(-L.coordinate).max(L.coordinate)
const size = z.number().min(-L.size).max(L.size)
const elementId = z.string().min(1).max(L.id)

const base = {
  id: elementId,
  x: coordinate,
  y: coordinate,
  width: size,
  height: size,
  angle: z.number().min(-L.angle).max(L.angle),
  strokeColor: z.string().max(L.color),
  fillColor: z.string().max(L.color).nullable(),
  strokeWidth: z.number().min(0).max(L.strokeWidth),
  strokeStyle: z.enum(['solid', 'dashed']),
  sketchiness: z.number().min(0).max(L.sketchiness),
  opacity: z.number().min(0).max(1),
  seed: z
    .number()
    .min(-(2 ** 53))
    .max(2 ** 53),
  index: z.string().min(1).max(L.index),
  groupId: z.string().max(L.id).nullable(),
}

// The hash addresses the asset over HTTP, where it is a path segment
// the server matches against this exact shape. An element still under
// construction carries an empty placeholder until its upload lands.
const assetHash = z.union([z.literal(''), z.string().regex(/^[a-f0-9]{64}$/)])

const point = z.object({ x: coordinate, y: coordinate })
const points = z.array(point).max(L.points)
const binding = z.object({ elementId: z.string().max(L.id) }).nullable()

const elementSchema = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('rectangle') }),
  z.object({ ...base, type: z.literal('ellipse') }),
  z.object({ ...base, type: z.literal('diamond') }),
  z.object({ ...base, type: z.literal('line'), points }),
  z.object({
    ...base,
    type: z.literal('arrow'),
    points,
    startBinding: binding,
    endBinding: binding,
  }),
  z.object({ ...base, type: z.literal('draw'), points }),
  z.object({
    ...base,
    type: z.literal('text'),
    text: z.string().max(L.text),
    fontSize: z.number().positive().max(L.fontSize),
    fontFamily: z.enum(['hand', 'ui']),
    textAlign: z.enum(['left', 'center', 'right']),
    containerId: z.string().max(L.id).nullable(),
  }),
  z.object({ ...base, type: z.literal('image'), assetHash }),
])

/**
 * Whether a value received from outside the engine (network, agent,
 * import) is a well-formed element. Extra properties are tolerated:
 * the engine ignores what it does not know.
 */
export function validateElement(value: unknown): value is BoardElement {
  return elementSchema.safeParse(value).success
}
