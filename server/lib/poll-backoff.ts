export class PollBackoff {
  private failures = 0
  private retryAt = Number.NEGATIVE_INFINITY

  constructor(private readonly baseMs = 40_000, private readonly maxMs = 5 * 60_000) {}

  blocked(now: number): boolean {
    return now < this.retryAt
  }

  failed(now: number): { failures: number; retryMs: number } {
    const retryMs = Math.min(this.maxMs, this.baseMs * 2 ** this.failures)
    this.failures++
    this.retryAt = now + retryMs
    return { failures: this.failures, retryMs }
  }

  succeeded(): boolean {
    const recovered = this.failures > 0
    this.failures = 0
    this.retryAt = Number.NEGATIVE_INFINITY
    return recovered
  }
}
