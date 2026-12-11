interface SeatOperations<T> {
  readNames(): Promise<readonly string[]>
  start(name: string): Promise<T>
}

/** Serialize admission for one root and role until DSH publishes the new child. */
export class SeatAdmission {
  private readonly pending = new Map<string, Promise<void>>()

  async start<T>(root: string, prefix: string, max: number, ops: SeatOperations<T>): Promise<T> {
    const key = `${root}/${prefix}`
    const previous = this.pending.get(key) ?? Promise.resolve()
    const turn = previous.then(async () => {
      const names = new Set(await ops.readNames())
      for (let slot = 1; slot <= max; slot++) {
        const name = `${prefix}-${slot.toString(36)}`
        if (!names.has(name)) return ops.start(name)
      }
      throw new Error('Role instance limit reached. Use send_message to continue an existing teammate.')
    })
    const settled = turn.then(() => undefined, () => undefined)
    this.pending.set(key, settled)
    try {
      return await turn
    } finally {
      if (this.pending.get(key) === settled) this.pending.delete(key)
    }
  }
}
