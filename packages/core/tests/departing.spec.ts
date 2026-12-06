import { Context } from '../src'
import { Message } from '../src/logger'
import { describe, expect, it, vi } from 'vitest'
import { sleep } from './utils'

function setup() {
  const root = new Context()
  const errors: Message[] = []
  root.logger.exporter({ colors: 0, levels: { default: 1 }, export: (msg) => errors.push(msg) })
  return { root, errors }
}

describe('Fiber: disposal during startup', () => {
  it('runs no plugin whose fiber was disposed before its first checkpoint', async () => {
    const { root, errors } = setup()
    const apply = vi.fn((ctx: Context) => { ctx.effect(() => () => {}) })
    const fiber = root.plugin(apply)
    fiber.dispose()
    await sleep(10)
    expect(apply.mock.calls).toHaveLength(0)
    expect(errors.map(msg => String(msg.args[0]))).toEqual([])
  })

  it('runs no plugin whose parent began unloading before the plugin\'s first checkpoint', async () => {
    const { root, errors } = setup()
    const child = vi.fn((ctx: Context) => { ctx.effect(() => () => {}) })
    const parent = root.plugin((ctx: Context) => {
      ctx.plugin(child)
      ctx.fiber.dispose()
    })
    await sleep(20)
    expect(child.mock.calls).toHaveLength(0)
    expect(errors.map(msg => String(msg.args[0]))).toEqual([])
    await parent.dispose()
  })
})

describe('Fiber.departing', () => {
  it('is false while a fiber and its ancestors are active, and true once it or an ancestor is going', async () => {
    const { root } = setup()
    let child!: Context
    let held: Promise<void> | undefined
    const parent = root.plugin((ctx: Context) => {
      ctx.plugin((inner: Context) => {
        child = inner
        // The parent's unload waits for this effect, so the child is observed while its ancestor unloads.
        inner.effect(() => () => held)
      })
    })
    await sleep(10)
    expect(child.fiber.departing).toBe(false)
    expect(parent.departing).toBe(false)
    let release!: () => void
    held = new Promise<void>(resolve => { release = resolve })
    const unloading = parent.dispose()
    expect(parent.departing).toBe(true)
    expect(child.fiber.departing).toBe(true)
    release()
    await unloading
    expect(child.fiber.departing).toBe(true)
  })
})
