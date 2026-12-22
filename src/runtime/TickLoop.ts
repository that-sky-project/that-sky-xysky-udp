export class TickLoop {

  declare logger: any;
  declare intervalMs: number;
  declare onTick: any;
  #timer: any = null
  #inFlight: any = null

  constructor ({ tickRate, intervalMs, onTick, logger }: any) {
    this.intervalMs = intervalMs ?? Math.max(1, Math.floor(1000 / tickRate))
    this.onTick = onTick
    this.logger = logger
  }

  start () {
    if (this.#timer !== null) return
    this.#timer = setInterval(() => {
      if (this.#inFlight) return
      try {
        const result = this.onTick()
        if (result && typeof result.then === 'function') {
          this.#inFlight = Promise.resolve(result)
            .catch(error => this.logger.error({ err: error }, 'tick failed'))
            .finally(() => { this.#inFlight = null })
        }
      } catch (error) {
        this.logger.error({ err: error }, 'tick failed')
      }
    }, this.intervalMs)
  }

  async stop () {
    if (this.#timer !== null) {
      clearInterval(this.#timer)
      this.#timer = null
    }
    await this.#inFlight
  }
}
