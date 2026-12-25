import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  checkNodeVersion,
  DOCTOR_BLOCK_ID,
  MINIMUM_NODE_VERSION,
  renderDoctorReport,
  runDoctor,
} from './cli-doctor.js'

const WORKSPACE = path.resolve(import.meta.dirname, '..')

describe('checkNodeVersion', () => {
  it.each(['v20.19.0', 'v22.5.0', 'v22.17.1'])('fails %s with an upgrade message', (version) => {
    const check = checkNodeVersion(version)

    expect(check.status).toBe('FAIL')
    expect(check.detail).toContain(version)
    expect(check.detail).toContain(`Upgrade to Node.js ${MINIMUM_NODE_VERSION} or later`)
  })

  it.each(['v23.11.1', 'v24.0.0', 'v24.3.0'])(
    'warns on %s, which lacks SQLite features',
    (version) => {
      const check = checkNodeVersion(version)

      expect(check.status).toBe('WARN')
      expect(check.detail).toContain('24.4.0+')
    },
  )

  it.each(['v22.18.0', 'v22.24.0', 'v24.4.0', 'v24.24.0', 'v26.0.0'])('passes %s', (version) => {
    expect(checkNodeVersion(version).status).toBe('PASS')
  })

  it('matches the minimum declared in package.json and package-lock.json', () => {
    const readJson = (file: string): unknown =>
      JSON.parse(fs.readFileSync(path.join(WORKSPACE, file), 'utf8'))
    const engines = { node: `>=${MINIMUM_NODE_VERSION}` }

    expect(readJson('package.json')).toMatchObject({ engines })
    expect(readJson('package-lock.json')).toMatchObject({ packages: { '': { engines } } })
  })
})

describe('runDoctor', () => {
  it('returns a report with block ID', () => {
    const report = runDoctor(WORKSPACE)

    expect(report.blockId).toBe(DOCTOR_BLOCK_ID)
  })

  it('detects healthy workspace', () => {
    const report = runDoctor(WORKSPACE)

    expect(report.healthy).toBe(true)
    expect(report.failCount).toBe(0)
  })

  it('checks Node.js version', () => {
    const report = runDoctor(WORKSPACE)
    const nodeCheck = report.checks.find((c) => c.name === 'Node.js version')

    expect(nodeCheck).toBeDefined()
    expect(nodeCheck?.status).toBe('PASS')
  })

  it('checks package.json', () => {
    const report = runDoctor(WORKSPACE)
    const pkgCheck = report.checks.find((c) => c.name === 'package.json')

    expect(pkgCheck).toBeDefined()
    expect(pkgCheck?.status).toBe('PASS')
    expect(pkgCheck?.detail).toContain('symbolwright')
  })

  it('checks runtime phases', () => {
    const report = runDoctor(WORKSPACE)
    const phaseCheck = report.checks.find((c) => c.name === 'Runtime phases')

    expect(phaseCheck).toBeDefined()
    expect(phaseCheck?.status).toBe('PASS')
    expect(phaseCheck?.detail).toContain('20/20')
  })

  it('checks safety posture', () => {
    const report = runDoctor(WORKSPACE)
    const safetyCheck = report.checks.find((c) => c.name === 'Safety posture')

    expect(safetyCheck).toBeDefined()
    expect(safetyCheck?.status).toBe('WARN')
  })

  it('checks provider gateway readiness without requiring live provider calls', () => {
    const report = runDoctor(WORKSPACE)
    const providerCheck = report.checks.find((c) => c.name === 'Provider gateway')

    expect(providerCheck).toBeDefined()
    expect(providerCheck?.status).not.toBe('FAIL')
    expect(providerCheck?.detail).toContain('providers registered')
    expect(providerCheck?.detail).toContain('secrets redacted')
  })

  it('checks sandbox configuration and readiness without requiring host fallback', () => {
    const report = runDoctor(WORKSPACE)
    const configCheck = report.checks.find((c) => c.name === 'Sandbox configuration')
    const readinessCheck = report.checks.find((c) => c.name === 'Sandbox readiness')

    expect(configCheck).toBeDefined()
    expect(configCheck?.status).toBe('PASS')
    expect(configCheck?.detail).toContain('image=')
    expect(configCheck?.detail).toContain('network=none')
    expect(readinessCheck).toBeDefined()
    expect(readinessCheck?.status).not.toBe('FAIL')
  })

  it('reports brokered egress state without enabling direct sandbox networking', () => {
    const report = runDoctor(WORKSPACE)
    const egressCheck = report.checks.find((check) => check.name === 'Sandbox egress')

    expect(egressCheck).toBeDefined()
    expect(egressCheck?.status).not.toBe('FAIL')
    expect(egressCheck?.detail).toMatch(/^(dependency-only|disabled|allowlisted):/)
  })

  it('reports the sandbox network runtime as offline-only by default without failing', () => {
    const report = runDoctor(WORKSPACE)
    const networkCheck = report.checks.find((check) => check.name === 'Sandbox network runtime')

    expect(networkCheck).toBeDefined()
    expect(networkCheck?.status).toBe('PASS')
    expect(networkCheck?.detail).toContain('offline-only')
  })

  it('detects missing workspace', () => {
    const report = runDoctor('/nonexistent/path')

    expect(report.healthy).toBe(false)
    expect(report.failCount).toBeGreaterThan(0)
  })
})

describe('renderDoctorReport', () => {
  it('renders readable output', () => {
    const report = runDoctor(WORKSPACE)
    const output = renderDoctorReport(report)

    expect(output).toContain('SymbolWright Doctor')
    expect(output).toContain('HEALTHY')
    expect(output).toContain('[PASS]')
    expect(output).toContain('passed')
  })

  it('renders provider gateway proof', () => {
    const output = renderDoctorReport(runDoctor(WORKSPACE))

    expect(output).toContain('Provider gateway')
    expect(output).toContain('secrets redacted')
  })

  it('renders sandbox diagnostics', () => {
    const output = renderDoctorReport(runDoctor(WORKSPACE))

    expect(output).toContain('Sandbox configuration')
    expect(output).toContain('Sandbox readiness')
    expect(output).toContain('Sandbox egress')
    expect(output).toContain('network=none')
  })
})
