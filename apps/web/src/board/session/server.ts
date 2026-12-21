export interface HostedBoard {
  boardId: string
  editKey: string
  viewKey: string
}

export class ServerError extends Error {
  readonly status: number

  constructor(status: number, message = `server answered ${status}`) {
    super(message)
    this.status = status
  }
}

export async function createHostedBoard(
  fetchFn: typeof fetch = fetch,
): Promise<HostedBoard> {
  const response = await fetchFn('/api/boards', { method: 'POST' })
  if (response.status !== 201) {
    throw new ServerError(response.status)
  }
  const body = (await response.json()) as HostedBoard
  return { boardId: body.boardId, editKey: body.editKey, viewKey: body.viewKey }
}

/** Answers worth waiting out: the upload rate limit, a busy server. */
const RETRYABLE = new Set([429, 503])
const UPLOAD_ATTEMPTS = 6

export async function uploadAsset(
  boardId: string,
  hash: string,
  blob: Blob,
  editKey: string,
  fetchFn: typeof fetch = fetch,
  wait: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetchFn(`/api/boards/${boardId}/assets/${hash}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${editKey}`,
        'content-type': blob.type,
      },
      body: blob,
    })
    if (response.status === 200 || response.status === 201) {
      return
    }
    if (!RETRYABLE.has(response.status) || attempt >= UPLOAD_ATTEMPTS) {
      throw new ServerError(response.status)
    }
    // The server allows a few uploads a second per address: sharing a
    // board with many images waits its turn instead of failing.
    await wait(Math.min(2_000 * 2 ** (attempt - 1), 30_000))
  }
}

export async function fetchAsset(
  boardId: string,
  hash: string,
  token: string,
  fetchFn: typeof fetch = fetch,
): Promise<Blob | null> {
  const response = await fetchFn(`/api/boards/${boardId}/assets/${hash}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (response.status === 404) {
    return null
  }
  if (!response.ok) {
    throw new ServerError(response.status)
  }
  return response.blob()
}

export function socketUrl(
  loc: { protocol: string; host: string } = location,
): string {
  return `${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}/ws`
}
