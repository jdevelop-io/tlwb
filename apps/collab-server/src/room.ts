import { validateElement } from '@tlwb/engine'
import {
  Awareness,
  applyAwarenessUpdate,
  removeAwarenessStates,
} from 'y-protocols/awareness'
import * as Y from 'yjs'
import type { Role } from './keys'
import {
  type AwarenessEntry,
  CLOSE,
  decodeAwarenessEntries,
  decodeMessage,
  encodeAwareness,
  encodeAwarenessEntries,
  encodeSyncStep1,
  encodeSyncStep2,
  encodeUpdate,
} from './protocol'

export interface RoomConnection {
  role: Role
  /**
   * The server's own MCP agent. Only it may present itself as an agent
   * on the awareness protocol: a browser claiming `isAgent` is reset.
   */
  agent?: boolean
  send(data: Uint8Array): void
  close(code: number, reason: string): void
}

export interface RoomOptions {
  maxMessageBytes: number
  maxDocBytes: number
  maxAwarenessBytes: number
  /**
   * Resolves with the sequence number the update was stored under;
   * rejects on a storage failure.
   */
  persist(update: Uint8Array): Promise<number>
  /**
   * The document now contains the update stored under `seq`. Awaited, so
   * anything it triggers (a compaction, say) runs inside the room queue
   * and can never observe a document missing an update it covers.
   */
  applied(seq: number): Promise<void>
  /** The clock awareness ownership is judged by; Date.now by default. */
  now?: () => number
}

export interface Room {
  readonly doc: Y.Doc
  join(connection: RoomConnection): void
  leave(connection: RoomConnection): void
  handleMessage(connection: RoomConnection, data: Uint8Array): Promise<void>
  /** Resolves once every message accepted so far has been processed. */
  drain(): Promise<void>
  connectionCount(): number
  closeAll(code: number, reason: string): void
  destroy(): void
}

const META_KEYS = new Set(['name', 'createdAt'])
const ROOT_TYPES = new Set(['elements', 'meta'])
export const MAX_BOARD_NAME = 120

function metaProblem(meta: Y.Map<unknown>): string | null {
  for (const key of meta.keys()) {
    if (!META_KEYS.has(key)) {
      return `meta.${key.slice(0, 32)}`
    }
  }
  const name = meta.get('name')
  if (
    name !== undefined &&
    (typeof name !== 'string' || name.length > MAX_BOARD_NAME)
  ) {
    return 'meta.name'
  }
  const createdAt = meta.get('createdAt')
  if (createdAt !== undefined && !Number.isFinite(createdAt)) {
    return 'meta.createdAt'
  }
  return null
}

/**
 * One board in memory. Every incoming update lands on a staging
 * document first; only a validated update reaches the room document,
 * whose own `update` event relays it. Messages are processed one at a
 * time per room so staging always equals the room document plus the
 * update under examination.
 */
// A client announces its own clientID, and a second one after a local
// reconnect on the same socket. Anything past this is a peer inflating
// the room's presence: states for ids beyond it are dropped, never
// applied or relayed.
const MAX_AWARENESS_IDS = 4
// A live client renews its awareness every 15 seconds. A connection
// silent for longer is most likely a half-open socket the client has
// already replaced (a network switch keeps the same clientID): its ids
// may then be taken over by the connection now speaking for them.
const AWARENESS_TAKEOVER_MS = 20_000
const MAX_PEER_NAME = 64

/**
 * The state as the room will apply and relay it, or null to drop the
 * entry. A browser never gets the agent badge, and a name is cut to
 * what the avatar stack can show. Anything that is not a JSON object
 * (or a removal) is dropped.
 */
function sanitizeAwarenessState(state: string, agent: boolean): string | null {
  if (state === 'null') {
    return state
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(state)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null
  }
  const value = parsed as Record<string, unknown>
  if (!agent && value.isAgent !== false) {
    value.isAgent = false
  }
  if (typeof value.name === 'string' && value.name.length > MAX_PEER_NAME) {
    value.name = value.name.slice(0, MAX_PEER_NAME)
  }
  return JSON.stringify(value)
}

export function createRoom(doc: Y.Doc, options: RoomOptions): Room {
  const connections = new Set<RoomConnection>()
  const awarenessIds = new Map<RoomConnection, Set<number>>()
  const lastAwareness = new Map<RoomConnection, number>()
  const now = options.now ?? Date.now
  const awareness = new Awareness(doc)
  awareness.setLocalState(null)
  let staging = new Y.Doc()
  Y.applyUpdate(staging, Y.encodeStateAsUpdate(doc))
  // An upper bound on the encoded document size, so the exact (and
  // O(document)) re-encode runs only when the limit is actually near,
  // instead of on every accepted message.
  let sizeBound = Y.encodeStateAsUpdate(doc).byteLength
  let queue: Promise<void> = Promise.resolve()

  const relay = (update: Uint8Array, origin: unknown) => {
    const message = encodeUpdate(update)
    for (const connection of connections) {
      if (connection !== origin) {
        connection.send(message)
      }
    }
  }
  doc.on('update', relay)

  awareness.on(
    'update',
    ({
      added,
      updated,
      removed,
    }: {
      added: number[]
      updated: number[]
      removed: number[]
    }) => {
      const message = encodeAwareness(awareness, [
        ...added,
        ...updated,
        ...removed,
      ])
      for (const connection of connections) {
        connection.send(message)
      }
    },
  )

  function rebuildStaging(): void {
    staging.destroy()
    staging = new Y.Doc()
    Y.applyUpdate(staging, Y.encodeStateAsUpdate(doc))
  }

  function reject(
    connection: RoomConnection,
    code: number,
    reason: string,
  ): void {
    rebuildStaging()
    connection.close(code, reason)
  }

  // ponytail: O(connections) scan per announced id; a room has a
  // handful of live connections, not thousands. Switch to a reverse
  // id -> owner map if a board's connection count ever makes this show
  // up in profiling.
  /** The other connection that announced `id` first, if any. */
  function otherOwner(
    connection: RoomConnection,
    id: number,
  ): RoomConnection | null {
    for (const [owner, ids] of awarenessIds) {
      if (owner !== connection && ids.has(id)) {
        return owner
      }
    }
    return null
  }

  /** Null when every touched element and the meta are well-formed. */
  function findProblem(touched: Set<string>): string | null {
    // Clients only ever use these two roots: anything else is data no
    // one validates, riding along in every snapshot and every sync.
    for (const name of staging.share.keys()) {
      if (!ROOT_TYPES.has(name)) {
        return 'unknown root type'
      }
    }
    const elements = staging.getMap('elements')
    for (const id of touched) {
      const raw = elements.get(id)
      if (raw === undefined) {
        continue // deleted
      }
      // The key is what clients address an element by: an element whose
      // own id names another one would make edits land on that other one.
      if (
        !(raw instanceof Y.Map) ||
        raw.get('id') !== id ||
        !validateElement(raw.toJSON())
      ) {
        return `element ${id.slice(0, 64)}`
      }
    }
    return metaProblem(staging.getMap('meta'))
  }

  async function processUpdate(
    connection: RoomConnection,
    update: Uint8Array,
  ): Promise<void> {
    const elements = staging.getMap('elements')
    const touched = new Set<string>()
    let changed = false
    const onElements = (events: Y.YEvent<Y.AbstractType<unknown>>[]) => {
      for (const event of events) {
        if (event.target === elements && event instanceof Y.YMapEvent) {
          for (const key of event.keysChanged) {
            touched.add(key)
          }
        } else {
          touched.add(String(event.path[0]))
        }
      }
    }
    // The bytes integrating this message actually produced. Collected
    // rather than kept as only the last: a single incoming message can
    // make staging fire `update` more than once.
    const emitted: Uint8Array[] = []
    const onUpdate = (data: Uint8Array) => {
      changed = true
      emitted.push(data)
    }
    elements.observeDeep(onElements)
    staging.on('update', onUpdate)
    let applied = true
    try {
      Y.applyUpdate(staging, update)
    } catch {
      applied = false
    } finally {
      elements.unobserveDeep(onElements)
      staging.off('update', onUpdate)
    }
    if (!applied) {
      reject(connection, CLOSE.invalid, 'malformed update')
      return
    }
    // An update whose dependencies are missing is parked by Yjs instead
    // of throwing: a struct dependency goes to `pendingStructs`, a
    // delete-set dependency to `pendingDs`. The parked bytes stay
    // queued and would silently merge into (or ride along with) a later
    // message, so anything left pending rejects the whole message,
    // whether or not this one also changed staging: a partly applicable
    // delete set does change it and does fire `update` while still
    // parking the rest. A single ordered WebSocket, synced through step
    // 1 and step 2, can only reference structs the server already
    // holds, because staging always equals the room document.
    if (
      staging.store.pendingStructs !== null ||
      staging.store.pendingDs !== null
    ) {
      reject(connection, CLOSE.invalid, 'out-of-order update')
      return
    }
    if (!changed) {
      return // nothing new: an empty step 2 or a replay
    }
    if (connection.role === 'view') {
      reject(connection, CLOSE.readOnly, 'read-only link')
      return
    }
    const problem = findProblem(touched)
    if (problem) {
      reject(connection, CLOSE.invalid, problem)
      return
    }
    // Persist and relay exactly what integrating this message produced,
    // see below. Its size plus the previous bound bounds the new size.
    const diff = Y.mergeUpdates(emitted)
    if (sizeBound + diff.byteLength > options.maxDocBytes) {
      const exact = Y.encodeStateAsUpdate(staging).byteLength
      if (exact > options.maxDocBytes) {
        reject(connection, CLOSE.tooLarge, 'document too large')
        return
      }
      sizeBound = exact
    } else {
      sizeBound += diff.byteLength
    }
    // Persist and relay exactly what integrating this message produced,
    // never a full re-encode: `Y.encodeStateAsUpdate(staging)` carries
    // the document's entire delete set, which would make the persisted
    // update log grow as O(updates x deletions) instead of O(this
    // update). `changed` is true here, so `emitted` is never empty.
    let seq: number
    try {
      seq = await options.persist(diff)
    } catch {
      reject(connection, CLOSE.storage, 'storage failure')
      return
    }
    Y.applyUpdate(doc, diff, connection)
    // Only now does the document contain what `seq` numbers, so only now
    // may anything snapshot it as covering `seq`.
    await options.applied(seq)
  }

  async function process(
    connection: RoomConnection,
    data: Uint8Array,
  ): Promise<void> {
    if (!connections.has(connection)) {
      return
    }
    try {
      await processMessage(connection, data)
    } catch {
      // Anything unexpected (a socket that throws on send, a doc that
      // fails to apply a diff it should accept) closes the offending
      // connection instead of wedging every other connection's queue.
      // Staging is rebuilt first: a throw between a successful persist
      // and the apply would otherwise leave it ahead of the room
      // document, and every later update would be validated against a
      // document nobody else has.
      rebuildStaging()
      connection.close(CLOSE.invalid, 'internal error')
    }
  }

  async function processMessage(
    connection: RoomConnection,
    data: Uint8Array,
  ): Promise<void> {
    if (data.byteLength > options.maxMessageBytes) {
      connection.close(CLOSE.tooLarge, 'message too large')
      return
    }
    const message = decodeMessage(data)
    switch (message.kind) {
      case 'sync-step1': {
        let step2: Uint8Array
        try {
          // The state vector is attacker-controlled bytes that
          // `decodeMessage` never validates beyond its own framing.
          step2 = encodeSyncStep2(doc, message.stateVector)
        } catch {
          connection.close(CLOSE.invalid, 'malformed state vector')
          return
        }
        connection.send(step2)
        return
      }
      case 'sync-update':
        await processUpdate(connection, message.update)
        return
      case 'awareness': {
        if (data.byteLength > options.maxAwarenessBytes) {
          connection.close(CLOSE.tooLarge, 'awareness too large')
          return
        }
        let entries: AwarenessEntry[]
        try {
          entries = decodeAwarenessEntries(message.update)
        } catch {
          return // malformed awareness payload: ignore it
        }
        const owned = awarenessIds.get(connection) ?? new Set<number>()
        awarenessIds.set(connection, owned)
        const nowMs = now()
        lastAwareness.set(connection, nowMs)
        const accepted: AwarenessEntry[] = []
        for (const entry of entries) {
          // A connection speaks only for the clientIDs it announced
          // first: a state for someone else's id would let any viewer
          // impersonate them, move their cursor, or freeze it with a
          // high clock. The one exception is an owner gone silent.
          const owner = otherOwner(connection, entry.clientId)
          if (owner) {
            const ownerSpoke = lastAwareness.get(owner) ?? 0
            if (nowMs - ownerSpoke < AWARENESS_TAKEOVER_MS) {
              continue
            }
            awarenessIds.get(owner)?.delete(entry.clientId)
          }
          if (!owned.has(entry.clientId)) {
            if (owned.size >= MAX_AWARENESS_IDS) {
              continue
            }
            owned.add(entry.clientId)
          }
          const state = sanitizeAwarenessState(
            entry.state,
            connection.agent === true,
          )
          if (state !== null) {
            accepted.push({ ...entry, state })
          }
        }
        if (accepted.length === 0) {
          return
        }
        try {
          applyAwarenessUpdate(
            awareness,
            encodeAwarenessEntries(accepted),
            connection,
          )
        } catch {
          // Malformed awareness payload: ignore it, do not break the room.
        }
        return
      }
      case 'query-awareness':
        connection.send(
          encodeAwareness(awareness, [...awareness.getStates().keys()]),
        )
        return
      case 'unknown':
        return
    }
  }

  function leave(connection: RoomConnection): void {
    connections.delete(connection)
    const owned = awarenessIds.get(connection)
    awarenessIds.delete(connection)
    lastAwareness.delete(connection)
    if (owned && owned.size > 0) {
      removeAwarenessStates(awareness, [...owned], null)
    }
  }

  return {
    doc,
    join(connection) {
      connections.add(connection)
      connection.send(encodeSyncStep1(doc))
      const states = [...awareness.getStates().keys()]
      if (states.length > 0) {
        connection.send(encodeAwareness(awareness, states))
      }
    },
    leave,
    handleMessage(connection, data) {
      // ponytail: one queue per room serializes every message; per-board
      // throughput is bounded by persistence latency. Batch inserts if
      // it shows.
      //
      // `process` never rejects (it catches everything itself), but the
      // chain is decoupled from the per-call result anyway: a rejection
      // must never be able to wedge every later message in this room.
      const next = queue.then(() => process(connection, data))
      queue = next.catch(() => {})
      return next
    },
    drain: () => queue,
    connectionCount: () => connections.size,
    closeAll(code, reason) {
      for (const connection of [...connections]) {
        connection.close(code, reason)
        leave(connection)
      }
    },
    destroy() {
      doc.off('update', relay)
      awareness.destroy()
      staging.destroy()
      connections.clear()
      awarenessIds.clear()
      lastAwareness.clear()
    },
  }
}
