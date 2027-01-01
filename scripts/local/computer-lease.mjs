/** Local runners share one physical desktop. The launcher owns its turn-long lease. */
export class ComputerLease {
  #owner
  #closed = false

  attach(child) {
    const release = () => {
      if (this.#owner === child) this.#owner = undefined
    }
    const message = value => {
      if (!value || typeof value !== "object") return
      if (value.type === "moyai:computer:release") return release()
      if (value.type !== "moyai:computer:claim" || typeof value.requestId !== "string" ||
          !value.requestId.length || value.requestId.length > 200 || !child.connected) return
      const granted = !this.#closed && (!this.#owner || this.#owner === child)
      if (granted) this.#owner = child
      try {
        child.send({ type: "moyai:computer:lease", requestId: value.requestId, granted }, error => {
          if (error && granted) release()
        })
      } catch {
        if (granted) release()
      }
    }
    const disconnect = () => {
      release()
      child.off("message", message)
    }
    child.on("message", message)
    child.once("exit", disconnect)
    child.once("disconnect", disconnect)
  }

  close() {
    this.#closed = true
    this.#owner = undefined
  }
}
