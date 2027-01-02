import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  DependencyLayerBindingStore,
  DependencyLayerBindingSummary,
} from './dependency-layer-binding-store.js'
import { reconcileDependencyLayers } from './dependency-layer-reconciliation.js'

const roots: string[] = []
const CLOCK = new Date('2026-07-30T12:00:00.000Z')

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })))
})

async function temporaryRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'symbolwright-layer-reconcile-'))
  roots.push(root)
  return root
}

function fakeBindingStore(
  summaries: readonly DependencyLayerBindingSummary[],
): DependencyLayerBindingStore {
  return { listBindings: vi.fn(async () => summaries) } as unknown as DependencyLayerBindingStore
}

function clockAt(when: Date): () => Date {
  return () => when
}

async function stamp(target: string, when: Date): Promise<void> {
  await fs.utimes(target, when, when)
}

describe('reconcileDependencyLayers', () => {
  it('returns bindings and zero removals when the layers directory does not exist yet', async () => {
    const stateRoot = await temporaryRoot()
    const bindings: readonly DependencyLayerBindingSummary[] = [
      { layerId: 'layer-1', boundAt: '2026-07-30T00:00:00.000Z', status: 'valid' },
    ]

    const result = await reconcileDependencyLayers({
      stateRoot,
      bindingStore: fakeBindingStore(bindings),
    })

    expect(result).toEqual({ bindings, orphanedTempDirsRemoved: 0, orphanedTempDirsSkipped: 0 })
  })

  it('removes an orphaned staging directory older than the minimum age', async () => {
    const stateRoot = await temporaryRoot()
    const layersRoot = path.join(stateRoot, 'layers')
    const orphan = path.join(layersRoot, '.layer-1-tmp-abc123')
    await fs.mkdir(orphan, { recursive: true })
    await stamp(orphan, CLOCK)

    const result = await reconcileDependencyLayers({
      stateRoot,
      bindingStore: fakeBindingStore([]),
      minOrphanAgeMs: 0,
      now: clockAt(CLOCK),
    })

    expect(result.orphanedTempDirsRemoved).toBe(1)
    await expect(fs.stat(orphan)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('never removes a staging directory younger than the minimum age, so an in-flight materialization is never raced', async () => {
    const stateRoot = await temporaryRoot()
    const layersRoot = path.join(stateRoot, 'layers')
    const inFlight = path.join(layersRoot, '.layer-2-tmp-def456')
    await fs.mkdir(inFlight, { recursive: true })
    await stamp(inFlight, CLOCK)

    const result = await reconcileDependencyLayers({
      stateRoot,
      bindingStore: fakeBindingStore([]),
      minOrphanAgeMs: 60 * 60 * 1000,
      now: clockAt(CLOCK),
    })

    expect(result.orphanedTempDirsRemoved).toBe(0)
    expect(result.orphanedTempDirsSkipped).toBe(1)
    await expect(fs.stat(inFlight)).resolves.toBeDefined()
  })

  it('never removes a real materialized layer directory, only entries matching the staging-dir naming pattern', async () => {
    const stateRoot = await temporaryRoot()
    const layersRoot = path.join(stateRoot, 'layers')
    const realLayer = path.join(layersRoot, 'layer-1')
    await fs.mkdir(realLayer, { recursive: true })
    await stamp(realLayer, CLOCK)

    const result = await reconcileDependencyLayers({
      stateRoot,
      bindingStore: fakeBindingStore([]),
      minOrphanAgeMs: 0,
      now: clockAt(CLOCK),
    })

    expect(result.orphanedTempDirsRemoved).toBe(0)
    await expect(fs.stat(realLayer)).resolves.toBeDefined()
  })

  it('bounds removals per pass via maxRemovals, deferring the rest to a future sweep', async () => {
    const stateRoot = await temporaryRoot()
    const layersRoot = path.join(stateRoot, 'layers')
    await fs.mkdir(layersRoot, { recursive: true })
    for (let i = 0; i < 3; i += 1) {
      const orphan = path.join(layersRoot, `.layer-${i}-tmp-x`)
      await fs.mkdir(orphan, { recursive: true })
      await stamp(orphan, CLOCK)
    }

    const result = await reconcileDependencyLayers({
      stateRoot,
      bindingStore: fakeBindingStore([]),
      minOrphanAgeMs: 0,
      maxRemovals: 2,
      now: clockAt(CLOCK),
    })

    expect(result.orphanedTempDirsRemoved).toBe(2)
    expect(result.orphanedTempDirsSkipped).toBe(1)
  })

  it('is idempotent -- a second pass over already-reconciled state removes nothing further', async () => {
    const stateRoot = await temporaryRoot()
    const layersRoot = path.join(stateRoot, 'layers')
    const orphan = path.join(layersRoot, '.layer-1-tmp-abc')
    await fs.mkdir(orphan, { recursive: true })
    await stamp(orphan, CLOCK)

    const first = await reconcileDependencyLayers({
      stateRoot,
      bindingStore: fakeBindingStore([]),
      minOrphanAgeMs: 0,
      now: clockAt(CLOCK),
    })
    const second = await reconcileDependencyLayers({
      stateRoot,
      bindingStore: fakeBindingStore([]),
      minOrphanAgeMs: 0,
      now: clockAt(CLOCK),
    })

    expect(first.orphanedTempDirsRemoved).toBe(1)
    expect(second.orphanedTempDirsRemoved).toBe(0)
  })

  it('treats a directory whose mtime is slightly ahead of now as age zero, so a zero minimum age still removes it', async () => {
    const stateRoot = await temporaryRoot()
    const layersRoot = path.join(stateRoot, 'layers')
    const orphan = path.join(layersRoot, '.layer-1-tmp-future')
    await fs.mkdir(orphan, { recursive: true })
    await stamp(orphan, new Date(CLOCK.getTime() + 5_000))

    const result = await reconcileDependencyLayers({
      stateRoot,
      bindingStore: fakeBindingStore([]),
      minOrphanAgeMs: 0,
      now: clockAt(CLOCK),
    })

    expect(result.orphanedTempDirsRemoved).toBe(1)
    await expect(fs.stat(orphan)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('still skips a future-mtime staging directory when the minimum age is positive, so clock skew cannot race an in-flight materialization', async () => {
    const stateRoot = await temporaryRoot()
    const layersRoot = path.join(stateRoot, 'layers')
    const inFlight = path.join(layersRoot, '.layer-2-tmp-future')
    await fs.mkdir(inFlight, { recursive: true })
    await stamp(inFlight, new Date(CLOCK.getTime() + 5_000))

    const result = await reconcileDependencyLayers({
      stateRoot,
      bindingStore: fakeBindingStore([]),
      minOrphanAgeMs: 60 * 60 * 1000,
      now: clockAt(CLOCK),
    })

    expect(result.orphanedTempDirsRemoved).toBe(0)
    expect(result.orphanedTempDirsSkipped).toBe(1)
    await expect(fs.stat(inFlight)).resolves.toBeDefined()
  })
})
