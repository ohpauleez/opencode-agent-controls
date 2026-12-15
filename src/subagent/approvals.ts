/** Most recent entries kept per map; older ones are dropped first. */
const LIMIT = 2000

function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > LIMIT) map.delete(map.keys().next().value!)
}

/**
 * Which child sessions may use which model, so the policy check on each model
 * request asks only once. A launch checked on the parent's side leaves an
 * expectation that the new child's first request claims.
 */
export class Approvals {
  private readonly children = new Map<string, true>()
  private readonly expected = new Map<string, number[]>()

  constructor(private readonly ttl = 5 * 60_000, private readonly now = () => Date.now()) {}

  approve(childID: string, model: string): void {
    remember(this.children, `${childID} ${model}`, true)
  }

  approved(childID: string, model: string): boolean {
    return this.children.has(`${childID} ${model}`)
  }

  /** A launch from `parentID` on `model` was allowed; its child has not been created yet. */
  expect(parentID: string, model: string): void {
    const key = `${parentID} ${model}`
    remember(this.expected, key, [...this.live(key), this.now() + this.ttl])
  }

  /** Use up one unexpired expectation for a new child of `parentID` on `model`. */
  claim(parentID: string, model: string): boolean {
    const key = `${parentID} ${model}`
    const live = this.live(key)
    if (!live.length) return false
    if (live.length > 1) this.expected.set(key, live.slice(1))
    else this.expected.delete(key)
    return true
  }

  private live(key: string): number[] {
    const now = this.now()
    return (this.expected.get(key) ?? []).filter((expiry) => expiry > now)
  }
}
