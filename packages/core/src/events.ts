import { defineProperty, Promisify } from 'cosmokit'
import { Context } from './context'
import { Fiber, FiberState } from './fiber'
import { DisposableList, symbols } from './utils'

export function isBailed(value: any) {
  return value !== null && value !== false && value !== undefined
}

export type Parameters<F> = F extends (...args: infer P) => any ? P : never
export type ReturnType<F> = F extends (...args: any) => infer R ? R : never
export type ThisType<F> = F extends (this: infer T, ...args: any) => any ? T : never

export type DispatchMode = 'emit' | 'parallel' | 'serial' | 'bail' | 'waterfall'

declare module './context' {
  export interface Context {
    /* eslint-disable max-len */
    parallel<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): Promise<void>
    parallel<K extends keyof Events>(thisArg: NoInfer<ThisType<Events[K]>>, name: K, ...args: Parameters<Events[K]>): Promise<void>
    emit<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): void
    emit<K extends keyof Events>(thisArg: NoInfer<ThisType<Events[K]>>, name: K, ...args: Parameters<Events[K]>): void
    serial<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): Promisify<ReturnType<Events[K]>>
    serial<K extends keyof Events>(thisArg: NoInfer<ThisType<Events[K]>>, name: K, ...args: Parameters<Events[K]>): Promisify<ReturnType<Events[K]>>
    bail<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): ReturnType<Events[K]>
    bail<K extends keyof Events>(thisArg: NoInfer<ThisType<Events[K]>>, name: K, ...args: Parameters<Events[K]>): ReturnType<Events[K]>
    waterfall<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): ReturnType<Events[K]>
    waterfall<K extends keyof Events>(thisArg: NoInfer<ThisType<Events[K]>>, name: K, ...args: Parameters<Events[K]>): ReturnType<Events[K]>
    on<K extends keyof Events>(name: K, listener: Events[K], options?: boolean | EventOptions): () => boolean
    once<K extends keyof Events>(name: K, listener: Events[K], options?: boolean | EventOptions): () => boolean
    /* eslint-enable max-len */
  }
}

export interface EventOptions {
  prepend?: boolean
  global?: boolean
}

export interface Hook extends EventOptions {
  ctx: Context
  callback: (...args: any[]) => any
  /** Registration position: appended hooks count up and prepended hooks count down, so ascending order is list order. */
  order: number
  /** The {@link Context.route} the hook is indexed under; `undefined` for global and unrouted hooks. */
  route?: unknown
}

/** The route index of one listener list: every hook is in exactly one sub-list, each in ascending `order`. */
interface RouteIndex {
  unrouted: Hook[]
  routed: Map<unknown, Hook[]>
}

function removeHook(list: Hook[], hook: Hook) {
  const index = list.indexOf(hook)
  if (index >= 0) list.splice(index, 1)
}

/** Merge hook lists, each in ascending `order`, into one list in ascending `order`. */
function mergeByOrder(lists: Hook[][]): Hook[] {
  const cursors = lists.map(() => 0)
  const merged: Hook[] = []
  for (;;) {
    let next = -1
    for (let index = 0; index < lists.length; index++) {
      const candidate = lists[index][cursors[index]]
      if (candidate !== undefined && (next < 0 || candidate.order < lists[next][cursors[next]].order)) next = index
    }
    if (next < 0) return merged
    const hook = lists[next][cursors[next]++]
    if (merged[merged.length - 1] !== hook) merged.push(hook)
  }
}

export class EventsService {
  _hooks: Record<keyof any, Hook[]> = {}
  private _routeIndex = new WeakMap<Hook[], RouteIndex>()
  private _order = 0

  constructor(private ctx: Context) {
    defineProperty(this, symbols.tracker, {
      property: 'ctx',
      noShadow: true,
    })

    this.on('internal/listener', function (this: Context, name, listener, options: EventOptions) {
      if (name === 'internal/update' && !options.global) {
        const hooks = this.fiber._hooks['internal/update'] ??= new DisposableList()
        const method = options.prepend ? 'unshift' : 'push'
        return hooks[method](listener)
      }
    })

    this.on('internal/update', function (config, noSave, next) {
      const cbs = [...this._hooks['internal/update'] || []]
      const _next = () => {
        const cb = cbs.shift() ?? next
        return cb.call(this, config, noSave, _next)
      }
      return _next()
    }, { global: true, prepend: true })
  }

  dispatch(type: string, args: any[]) {
    const thisArg = typeof args[0] === 'object' || typeof args[0] === 'function' ? args.shift() : null
    const name: string = args.shift()
    if (!name.startsWith('internal/') && this._hooks['internal/dispatch']?.length) {
      this.emit('internal/dispatch', type, name, args, thisArg)
    }
    const hooks = this._hooks[name]
    const callbacks: ((...args: any[]) => any)[] = []
    if (!hooks?.length) return callbacks
    const filter = thisArg?.[Context.filter]
    const routes = filter ? thisArg[Context.routes] : undefined
    const candidates = typeof routes === 'function' ? this._routedCandidates(hooks, routes.call(thisArg)) : hooks
    for (const hook of candidates) {
      if (hook.global || !filter || filter.call(thisArg, hook.ctx)) callbacks.push(hook.callback.bind(thisArg))
    }
    return callbacks
  }

  /** The unrouted hooks and the hooks routed to one of `keys`, in registration order. */
  private _routedCandidates(hooks: Hook[], keys: Iterable<unknown>): Hook[] {
    const index = this._routeIndex.get(hooks)
    // a list filled outside `register` has no index and is dispatched whole
    if (!index) return hooks
    const lists: Hook[][] = index.unrouted.length ? [index.unrouted] : []
    for (const key of keys) {
      const routed = index.routed.get(key)
      if (routed?.length) lists.push(routed)
    }
    if (lists.length === 0) return []
    if (lists.length === 1) return lists[0]
    return mergeByOrder(lists)
  }

  async parallel(...args: any[]) {
    const results = await Promise.allSettled(this.dispatch('emit', args).map(async cb => cb(...args)))
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (errors.length) throw new AggregateError(errors.map(error => error.reason))
  }

  emit(...args: any[]) {
    this.dispatch('emit', args).map(cb => cb(...args))
  }

  async serial(...args: any[]) {
    for (const cb of this.dispatch('serial', args)) {
      const result = await cb(...args)
      if (isBailed(result)) return result
    }
  }

  bail(...args: any[]) {
    for (const cb of this.dispatch('bail', args)) {
      const result = cb(...args)
      if (isBailed(result)) return result
    }
  }

  waterfall(...args: any[]) {
    const cbs = this.dispatch('waterfall', args)
    const inner = args.pop()
    const next = () => {
      const cb = cbs.shift() ?? inner
      return cb(...args)
    }
    args.push(next)
    return next()
  }

  register(label: string, hooks: Hook[], callback: any, options: EventOptions): () => void {
    const method = options.prepend ? 'unshift' : 'push'
    return this.ctx.fiber.effect(() => {
      const ctx = this.ctx
      const order = options.prepend ? -++this._order : ++this._order
      const route = options.global ? undefined : ctx[Context.route]
      const hook: Hook = { ctx, callback, ...options, order, route }
      hooks[method](hook)
      let index = this._routeIndex.get(hooks)
      if (!index) this._routeIndex.set(hooks, index = { unrouted: [], routed: new Map() })
      let list = index.unrouted
      if (route !== undefined) {
        list = index.routed.get(route)!
        if (!list) index.routed.set(route, list = [])
      }
      list[method](hook)
      return () => this.unregister(hooks, callback)
    }, label)
  }

  unregister(hooks: Hook[], callback: any) {
    const index = hooks.findIndex(hook => hook.callback === callback)
    if (index >= 0) {
      const [hook] = hooks.splice(index, 1)
      const routeIndex = this._routeIndex.get(hooks)
      if (routeIndex) {
        const routed = hook.route === undefined ? undefined : routeIndex.routed.get(hook.route)
        removeHook(routed ?? routeIndex.unrouted, hook)
        if (routed?.length === 0) routeIndex.routed.delete(hook.route)
      }
      return true
    }
  }

  on(name: string | symbol, listener: (...args: any) => any, options?: boolean | EventOptions) {
    if (typeof options !== 'object') {
      options = { prepend: options }
    }

    // handle special events
    this.ctx.fiber.assertActive()
    listener = this.ctx.reflect.bind(listener)
    const result = this.bail(this.ctx, 'internal/listener', name, listener, options)
    if (result) return result

    const hooks = this._hooks[name] ||= []
    const label = `ctx.on(${typeof name === 'string' ? JSON.stringify(name) : name.toString()})`
    return this.register(label, hooks, listener, options)
  }

  once(name: string, listener: (...args: any) => any, options?: boolean | EventOptions) {
    const dispose = this.on(name, function (...args: any[]) {
      dispose()
      return listener.apply(this, args)
    }, options)
    return dispose
  }
}

export interface Events {
  'internal/plugin'(fiber: Fiber): void
  'internal/status'(fiber: Fiber, oldValue: FiberState): void
  'internal/service'(this: Context, name: string, value: any): void
  'internal/update'(this: Fiber, config: any, noSave: boolean, next: () => void): void
  'internal/get'(ctx: Context, name: string, error: Error, next: () => any): any
  'internal/set'(ctx: Context, name: string, value: any, error: Error, next: () => boolean): boolean
  'internal/listener'(this: Context, name: string, listener: any, prepend: boolean): void
  'internal/dispatch'(mode: DispatchMode, name: string, args: any[], thisArg: any): void
}
