import { Context, Hook } from '../src'
import { expect, describe, it } from 'vitest'

const event = 'route-index/probe'

/** A deterministic 32-bit generator (mulberry32), so a failing seed reproduces. */
function generator(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

/** A child context whose listeners are routed to `route`, admitted by receivers whose `scope` includes it. */
function routed(root: Context, route: string | undefined) {
  const ctx = root.extend()
  if (route !== undefined) (ctx as any)[Context.route] = route
  return ctx
}

/** A receiver that admits unrouted listeners and the listeners of `scope`, and names `scope` as its routes when asked. */
function receiver(scope: string[], exposeRoutes: boolean) {
  const target: any = {
    [Context.filter]: (ctx: Context) => {
      const route = (ctx as any)[Context.route]
      return route === undefined || scope.includes(route)
    },
  }
  if (exposeRoutes) target[Context.routes] = () => scope
  return target
}

/** Upstream's selection, the oracle: every hook of the event the receiver's filter admits, in list order. */
function upstream(root: Context, thisArg: any) {
  const calls: number[] = []
  const filter = thisArg?.[Context.filter]
  const hooks: Hook[] = root.events._hooks[event] ?? []
  for (const hook of hooks.filter(hook => hook.global || !filter || filter.call(thisArg, hook.ctx))) {
    hook.callback.call(thisArg, calls)
  }
  return calls
}

function indexed(root: Context, thisArg: any) {
  const calls: number[] = []
  root.emit(thisArg, event as any, calls)
  return calls
}

describe('Route-indexed dispatch', () => {
  it('offers a routed receiver the same listeners in the same order as upstream filtering', () => {
    const routes = ['a', 'b', 'c', 'd']
    for (let seed = 1; seed <= 50; seed++) {
      const random = generator(seed)
      const root = new Context()
      const disposers: (() => void)[] = []
      for (let step = 0; step < 120; step++) {
        const roll = random()
        if (roll < 0.2 && disposers.length) {
          disposers.splice(Math.floor(random() * disposers.length), 1)[0]()
          continue
        }
        const id = step
        const route = roll < 0.35 ? undefined : routes[Math.floor(random() * routes.length)]
        const ctx = routed(root, route)
        disposers.push(ctx.on(event as any, (calls: number[]) => { calls.push(id) }, {
          prepend: random() < 0.3,
          global: random() < 0.1,
        }))
      }
      for (const scope of [[], ['a'], ['b', 'd'], routes]) {
        const target = receiver(scope, true)
        expect(indexed(root, target), `seed ${seed}, scope ${scope.join(',')}`).to.deep.equal(upstream(root, target))
      }
      expect(indexed(root, receiver(['c'], false))).to.deep.equal(upstream(root, receiver(['c'], false)))
      expect(indexed(root, null)).to.deep.equal(upstream(root, null))
    }
  })

  it('never offers a routed receiver a listener routed to a key it does not name', () => {
    const root = new Context()
    const seen: string[] = []
    routed(root, 'a').on(event as any, () => { seen.push('a') })
    routed(root, 'b').on(event as any, () => { seen.push('b') })
    // the filter would admit both, but `routes` names only `a`
    root.emit({ [Context.filter]: () => true, [Context.routes]: () => ['a'] } as any, event as any)
    expect(seen).to.deep.equal(['a'])
  })

  it('emits internal/dispatch only while a listener for it is registered', () => {
    const root = new Context()
    const dispatched: string[] = []
    root.on(event as any, () => {})
    root.emit(event as any)
    const dispose = root.on('internal/dispatch', (_type, name) => { dispatched.push(String(name)) })
    root.emit(event as any)
    dispose()
    root.emit(event as any)
    expect(dispatched).to.deep.equal([event])
  })

  it('dispatches a list filled outside register whole, and keeps the index after unregistering every routed hook', () => {
    const root = new Context()
    const calls: number[] = []
    const foreign: Hook = { ctx: routed(root, 'z'), callback: () => { calls.push(1) }, order: 0 }
    root.events._hooks[event] = [foreign]
    root.emit(receiver(['a'], true), event as any)
    expect(calls).to.deep.equal([])
    root.emit(receiver(['z'], true), event as any)
    expect(calls).to.deep.equal([1])

    const other = 'route-index/other'
    const dispose = routed(root, 'a').on(other as any, () => { calls.push(2) })
    dispose()
    routed(root, 'a').on(other as any, () => { calls.push(3) })
    root.emit(receiver(['a'], true), other as any)
    expect(calls).to.deep.equal([1, 3])
  })
})
