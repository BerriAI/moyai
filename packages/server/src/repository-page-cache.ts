type Page<T> = { value: T; validator: string | null }

export class RepositoryPageCache<T> {
  private readonly pages = new Map<string, { value: T; validator: string; fetchedAt: number }>()

  constructor(
    private readonly freshMs: number,
    private readonly limit: number,
    private readonly now: () => number,
  ) {}

  async read(scope: string, key: string, load: (validator?: string) => Promise<Page<T> | null>) {
    const pageKey = `${scope}\0${key}`
    const cached = this.pages.get(pageKey)
    if (cached && this.now() - cached.fetchedAt < this.freshMs) {
      return { value: cached.value, cacheHit: true }
    }
    const page = await load(cached?.validator)
    if (!page) {
      if (!cached) throw new Error("Cannot revalidate an uncached repository page.")
      cached.fetchedAt = this.now()
      return { value: cached.value, cacheHit: true }
    }
    if (page.validator) {
      if (this.pages.size >= this.limit && !this.pages.has(pageKey)) {
        this.pages.delete(this.pages.keys().next().value!)
      }
      this.pages.set(pageKey, { value: page.value, validator: page.validator, fetchedAt: this.now() })
    }
    return { value: page.value, cacheHit: false }
  }

  evictScope(scope: string) {
    const prefix = `${scope}\0`
    for (const key of this.pages.keys()) {
      if (key.startsWith(prefix)) this.pages.delete(key)
    }
  }
}
