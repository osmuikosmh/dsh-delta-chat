/**
 * A transport that does nothing but remember what it was asked to send.
 * Used by the core's own tests and as the reference implementation for
 * adapter authors.
 */
export function loopbackAdapter({ id = 'loopback', displayName = 'Loopback', capabilities = {} } = {}) {
  const sent = []
  const typingCalls = []
  const readCalls = []
  const files = []
  const recalled = []
  let counter = 0
  return {
    id,
    displayName,
    capabilities: { files: true, typing: true, readReceipts: true, groups: false, ...capabilities },
    commandPrefixes: () => ({ kernel: ['/', '／'], adapter: ['//', '／／'] }),
    sent,
    typingCalls,
    readCalls,
    files,
    recalled,
    async start() {},
    async stop() {},
    async send(ref, msg) {
      const messageId = `m${++counter}`
      sent.push({ chatId: ref.chatId, ...msg, messageId })
      return { messageId }
    },
    async sendFile(ref, file) {
      const messageId = `f${++counter}`
      files.push({ chatId: ref.chatId, ...file, messageId })
      return { messageId }
    },
    async recallMessages(ref, messageIds = []) {
      recalled.push({ chatId: ref.chatId, ids: [...messageIds] })
      return { deleted: messageIds.length, errors: [] }
    },
    async typing(ref, on) {
      typingCalls.push([ref.chatId, Boolean(on)])
    },
    async markRead(ref, ids) {
      readCalls.push([ref.chatId, ids])
    },
  }
}

/** Run the engine's queue for this conversation until it drains. */
export async function drain(engine, key, { timeoutMs = 2000 } = {}) {
  const started = Date.now()
  while (engine.queues.get(key) || engine.groupBusy?.(key)) {
    if (Date.now() - started > timeoutMs) throw new Error('turn did not finish in time')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
