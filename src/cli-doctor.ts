import fs from 'node:fs'
import path from 'node:path'

import { getSymbolWrightFoundationSnapshot } from './symbolwright-foundation.js'
import {
  getCompletedRuntimeBuildPhaseCount,
  RUNTIME_BUILD_PHASES,
} from './runtime/runtime-build-state.js'
import {
  resolveSymbolWrightConfig,
  validateSymbolWrightConfig,
} from './config/symbolwright-config.js'
import { ProviderGateway } from './providers/provider-gateway.js'
import { loadEgressOperatorState } from './sandbox/egress-operator-state.js'
import {
  getOrCreateApplicationSandboxNetworkRuntime,
  sandboxNetworkReadinessDetail,
} from './sandbox/sandbox-network-runtime.js'
import { runSandboxReadinessCheck } from './runtime/sandbox/sandbox-diagnostics.js'
import { renderDockerSandboxConfig } from './runtime/sandbox/sandbox-runner.js'
import { assembleAgentTools } from './runtime/tools/tool-assembly.js'
import { resolveStoragePaths } from './storage/storage-paths.js'

export const DOCTOR_BLOCK_ID = 'SYMBOLWRIGHT-DOCTOR-01' as const

export type DoctorCheckStatus = 'PASS' | 'FAIL' | 'WARN'

export interface DoctorCheck {
  readonly name: string
  readonly status: DoctorCheckStatus
  readonly detail: string
}

export interface DoctorReport {
  readonly blockId: typeof DOCTOR_BLOCK_ID
  readonly checks: readonly DoctorCheck[]
  readonly passCount: number
  readonly failCount: number
  readonly warnCount: number
  readonly healthy: boolean
}

/** Lowest supported Node.js version. Must match `engines.node` in package.json. */
export const MINIMUM_NODE_VERSION = '22.18.0'

export function checkNodeVersion(version: string = process.version): DoctorCheck {
  const name = 'Node.js version'
  const [major = 0, minor = 0] = version.replace(/^v/, '').split('.').map(Number)

  if (major < 22 || (major === 22 && minor < 18)) {
    return {
      name,
      status: 'FAIL',
      detail: `${version} is not supported. Upgrade to Node.js ${MINIMUM_NODE_VERSION} or later (Node.js 24 is also supported).`,
    }
  }
  // These are newer than the minimum but predate the `node:sqlite` features backported to 22.18.0.
  if (major === 23 || (major === 24 && minor < 4)) {
    return {
      name,
      status: 'WARN',
      detail: `${version} lacks SQLite features SymbolWright needs. Use Node.js 22.18.0+ (22.x) or 24.4.0+.`,
    }
  }
  return { name, status: 'PASS', detail: `${version} (>= ${MINIMUM_NODE_VERSION} required)` }
}

function checkPackageJson(workspaceRoot: string): DoctorCheck {
  const pkgPath = path.join(workspaceRoot, 'package.json')
  if (!fs.existsSync(pkgPath)) {
    return { name: 'package.json', status: 'FAIL', detail: 'Not found' }
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { name?: string; version?: string }
    if (pkg.name === 'symbolwright' && typeof pkg.version === 'string') {
      return { name: 'package.json', status: 'PASS', detail: `${pkg.name}@${pkg.version}` }
    }
    return {
      name: 'package.json',
      status: 'WARN',
      detail: `name="${String(pkg.name)}", version="${String(pkg.version)}"`,
    }
  } catch {
    return { name: 'package.json', status: 'FAIL', detail: 'Failed to parse' }
  }
}

function checkNodeModules(workspaceRoot: string): DoctorCheck {
  const nmPath = path.join(workspaceRoot, 'node_modules')
  if (fs.existsSync(nmPath)) {
    return { name: 'Dependencies installed', status: 'PASS', detail: 'node_modules present' }
  }
  return {
    name: 'Dependencies installed',
    status: 'FAIL',
    detail: 'node_modules missing — run npm install',
  }
}

function checkTsConfig(workspaceRoot: string): DoctorCheck {
  const tsPath = path.join(workspaceRoot, 'tsconfig.json')
  if (fs.existsSync(tsPath)) {
    return { name: 'TypeScript config', status: 'PASS', detail: 'tsconfig.json present' }
  }
  return { name: 'TypeScript config', status: 'FAIL', detail: 'tsconfig.json missing' }
}

function checkRuntimePhases(): DoctorCheck {
  const completed = getCompletedRuntimeBuildPhaseCount()
  const total = RUNTIME_BUILD_PHASES.length
  if (completed === total) {
    return { name: 'Runtime phases', status: 'PASS', detail: `${completed}/${total} complete` }
  }
  return { name: 'Runtime phases', status: 'WARN', detail: `${completed}/${total} complete` }
}

function checkSafetyPosture(): DoctorCheck {
  const snap = getSymbolWrightFoundationSnapshot()
  const violations: string[] = []
  if (snap.mutationEnabled) violations.push('mutation')
  if (snap.githubWriteEnabled) violations.push('githubWrite')
  if (snap.bashExecutionEnabled) violations.push('bashExecution')
  if (snap.networkIngestionEnabled) violations.push('networkIngestion')

  if (violations.length === 0) {
    return {
      name: 'Safety posture',
      status: 'PASS',
      detail: 'All gates locked (mutation, GitHub write, bash, network)',
    }
  }
  return { name: 'Safety posture', status: 'WARN', detail: `Enabled: ${violations.join(', ')}` }
}

function checkSourceDirectory(workspaceRoot: string): DoctorCheck {
  const srcPath = path.join(workspaceRoot, 'src')
  if (fs.existsSync(srcPath) && fs.statSync(srcPath).isDirectory()) {
    return { name: 'Source directory', status: 'PASS', detail: 'src/ present' }
  }
  return { name: 'Source directory', status: 'FAIL', detail: 'src/ missing' }
}

function checkApiKey(): DoctorCheck {
  const config = resolveSymbolWrightConfig()
  const validation = validateSymbolWrightConfig(config)
  if (validation.redactedSummary.hasApiKey) {
    return {
      name: 'API key',
      status: 'PASS',
      detail: `Present (${validation.redactedSummary.apiKeyPreview ?? 'set'})`,
    }
  }
  return {
    name: 'API key',
    status: 'WARN',
    detail: 'Missing — set ANTHROPIC_API_KEY or add to config',
  }
}

function checkProviderGateway(): DoctorCheck {
  try {
    const gateway = new ProviderGateway()
    const redactedConfig = gateway.getRedactedConfig()
    const statuses = gateway.getProviderStatuses()
    const configuredCount = statuses.filter((status) => status.status === 'configured').length
    const missingCredentialCount = statuses.filter(
      (status) => status.status === 'missing_credentials',
    ).length
    const disabledCount = statuses.filter((status) => status.status === 'disabled').length
    const hasUnexpectedSecretState = redactedConfig.providers.some(
      (provider) => provider.apiKey !== 'configured' && provider.apiKey !== 'missing',
    )

    if (statuses.length === 0) {
      return {
        name: 'Provider gateway',
        status: 'FAIL',
        detail: 'No provider adapters registered',
      }
    }

    if (hasUnexpectedSecretState) {
      return {
        name: 'Provider gateway',
        status: 'FAIL',
        detail: 'Provider report contains an unexpected secret state',
      }
    }

    const detail = [
      `${statuses.length} providers registered`,
      `${configuredCount} configured`,
      `${missingCredentialCount} missing credentials`,
      `${disabledCount} disabled`,
      `active=${redactedConfig.activeProvider ?? 'not configured'}`,
      'secrets redacted',
    ].join('; ')

    return {
      name: 'Provider gateway',
      status: configuredCount > 0 ? 'PASS' : 'WARN',
      detail,
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      name: 'Provider gateway',
      status: 'FAIL',
      detail: `Provider gateway failed: ${message}`,
    }
  }
}

function checkSandboxConfiguration(): DoctorCheck {
  const report = runSandboxReadinessCheck()
  return {
    name: 'Sandbox configuration',
    status: 'PASS',
    detail: renderDockerSandboxConfig(report.config),
  }
}

function checkSandboxReadiness(): DoctorCheck {
  const report = runSandboxReadinessCheck()
  if (report.ready) {
    return {
      name: 'Sandbox readiness',
      status: 'PASS',
      detail: 'Docker sandbox is available for isolated command execution.',
    }
  }

  const dockerCheck = report.checks.find((check) => check.name === 'Docker availability')
  return {
    name: 'Sandbox readiness',
    status: 'WARN',
    detail:
      dockerCheck?.detail ??
      'Docker sandbox is unavailable; sandboxed execution will stop instead of using host fallback.',
  }
}

function checkSandboxEgress(workspaceRoot: string): DoctorCheck {
  const state = loadEgressOperatorState(process.env, workspaceRoot)
  const status: DoctorCheckStatus =
    state.state === 'allowlisted'
      ? 'PASS'
      : state.state === 'denied' || state.state === 'unsupported'
        ? 'FAIL'
        : 'WARN'
  return {
    name: 'Sandbox egress',
    status,
    detail: `${state.state}: ${state.detail}`,
  }
}

function checkSandboxNetworkRuntime(workspaceRoot: string): DoctorCheck {
  try {
    const runtime = getOrCreateApplicationSandboxNetworkRuntime({ workspaceRoot })
    return {
      name: 'Sandbox network runtime',
      status: 'PASS',
      detail: sandboxNetworkReadinessDetail(runtime.status),
    }
  } catch (error) {
    return {
      name: 'Sandbox network runtime',
      status: 'FAIL',
      detail: `Failed to load sandbox network policy: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

function checkToolRegistry(): DoctorCheck {
  const tools = assembleAgentTools()
  if (tools.length >= 30) {
    return { name: 'Tool registry', status: 'PASS', detail: `${tools.length} tools registered` }
  }
  return {
    name: 'Tool registry',
    status: 'WARN',
    detail: `Only ${tools.length} tools (expected 30+)`,
  }
}

function checkSessionsDir(workspaceRoot: string): DoctorCheck {
  const paths = resolveStoragePaths(workspaceRoot)
  if (fs.existsSync(paths.sessionsDir)) {
    return { name: 'Sessions directory', status: 'PASS', detail: paths.sessionsDir }
  }
  return {
    name: 'Sessions directory',
    status: 'WARN',
    detail: 'Not yet created (will be on first run)',
  }
}

function checkWorkspaceConfig(workspaceRoot: string): DoctorCheck {
  const configPath = path.join(workspaceRoot, '.symbolwright', 'workspace.json')
  if (!fs.existsSync(configPath)) {
    return {
      name: 'Workspace config',
      status: 'WARN',
      detail: 'No .symbolwright/workspace.json found',
    }
  }
  try {
    JSON.parse(fs.readFileSync(configPath, 'utf8'))
    return { name: 'Workspace config', status: 'PASS', detail: configPath }
  } catch {
    return {
      name: 'Workspace config',
      status: 'FAIL',
      detail: 'Invalid JSON in .symbolwright/workspace.json',
    }
  }
}

function checkMemoryDir(workspaceRoot: string): DoctorCheck {
  const memDir = path.join(workspaceRoot, '.symbolwright', 'memory')
  if (fs.existsSync(memDir)) {
    return { name: 'Project memory', status: 'PASS', detail: memDir }
  }
  return {
    name: 'Project memory',
    status: 'WARN',
    detail: 'Not yet created (will be on first run)',
  }
}

export function runDoctor(workspaceRoot: string): DoctorReport {
  const checks: DoctorCheck[] = [
    checkNodeVersion(),
    checkPackageJson(workspaceRoot),
    checkNodeModules(workspaceRoot),
    checkTsConfig(workspaceRoot),
    checkSourceDirectory(workspaceRoot),
    checkRuntimePhases(),
    checkSafetyPosture(),
    checkApiKey(),
    checkProviderGateway(),
    checkSandboxConfiguration(),
    checkSandboxReadiness(),
    checkSandboxEgress(workspaceRoot),
    checkSandboxNetworkRuntime(workspaceRoot),
    checkToolRegistry(),
    checkSessionsDir(workspaceRoot),
    checkMemoryDir(workspaceRoot),
    checkWorkspaceConfig(workspaceRoot),
  ]

  const passCount = checks.filter((c) => c.status === 'PASS').length
  const failCount = checks.filter((c) => c.status === 'FAIL').length
  const warnCount = checks.filter((c) => c.status === 'WARN').length

  return {
    blockId: DOCTOR_BLOCK_ID,
    checks,
    passCount,
    failCount,
    warnCount,
    healthy: failCount === 0,
  }
}

export function renderDoctorReport(report: DoctorReport): string {
  const statusIcon = (s: DoctorCheckStatus): string => {
    switch (s) {
      case 'PASS':
        return '[PASS]'
      case 'FAIL':
        return '[FAIL]'
      case 'WARN':
        return '[WARN]'
    }
  }

  const lines = [
    'SymbolWright Doctor',
    '',
    `Block: ${report.blockId}`,
    `Health: ${report.healthy ? 'HEALTHY' : 'UNHEALTHY'}`,
    '',
    'Checks:',
    ...report.checks.map((c) => `  ${statusIcon(c.status)} ${c.name}: ${c.detail}`),
    '',
    `Summary: ${report.passCount} passed, ${report.failCount} failed, ${report.warnCount} warnings`,
  ]

  return lines.join('\n')
}

export function renderDoctorCommand(workspaceRoot: string): string {
  const report = runDoctor(workspaceRoot)
  return renderDoctorReport(report)
}
