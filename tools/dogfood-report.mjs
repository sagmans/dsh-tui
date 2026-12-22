/**
 * Inventory validation and report generation shared by the portable PTY dogfood runner.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ACTION_CATALOG } from '../lib/input/action-catalog.js'
import { LOCAL_COMMANDS } from '../lib/input/submission.js'
import { PALETTE_NAMES, TUI_TOKENS } from '../lib/theme-tokens.js'
import { PRIVATE_FILE_MODE } from './dogfood-constants.mjs'
import { validateScenarioAddedPostconditions } from './dogfood-observation.mjs'

/** Validate command, action, appearance, and feature-to-scenario inventory consistency. */
export function validateInventoryAndScenarios(root, scenarios, inventory) {
  if (
    JSON.stringify(inventory.commands.map((row) => row.command).sort()) !==
    JSON.stringify([...LOCAL_COMMANDS].sort())
  )
    throw new Error('dogfood: command inventory drifted')
  if (
    JSON.stringify(inventory.actions.map((row) => [row.id, row.defaultKeys])) !==
    JSON.stringify(ACTION_CATALOG.map((row) => [row.id, row.defaultKeys]))
  )
    throw new Error('dogfood: action inventory drifted')
  if (
    JSON.stringify(inventory.appearance.tokens) !== JSON.stringify(TUI_TOKENS) ||
    JSON.stringify(inventory.appearance.paletteNames) !== JSON.stringify(PALETTE_NAMES)
  )
    throw new Error('dogfood: appearance inventory drifted')
  for (const scenario of [...scenarios.free, ...scenarios.paid]) {
    if (!/^[a-z][a-z0-9-]*$/u.test(scenario.id)) throw new Error('dogfood: invalid scenario id')
    validateScenarioAddedPostconditions(scenario)
  }
  const allScenarios = [
    ...scenarios.free,
    ...scenarios.paid,
    ...scenarios.manual,
    ...(scenarios.herdr ?? []),
    ...(scenarios.herdrPaid ?? []),
    ...(scenarios.tmux ?? []),
  ]
  for (const feature of inventory.features) {
    for (const source of feature.sources)
      if (!existsSync(join(root, source)))
        throw new Error(`dogfood: missing feature owner ${source}`)
    for (const id of feature.scenarios)
      if (!allScenarios.some((row) => row.id === id))
        throw new Error(`dogfood: missing scenario ${id} for ${feature.id}`)
  }
  for (const scenario of scenarios.free) {
    if (!scenario.catalog) continue
    scenario.steps = inventory.actions
      .flatMap((row) => [
        { command: `/keys ${row.layer}`, expect: 'actions' },
        { type: row.id, expect: `${row.id} =` },
        { key: 'escape', absent: 'actions' },
      ])
      .concat([{ command: '/quit', exit: true }])
  }
}

function buildFeatureCoverage(scenarios, inventory, results, herdr, tmux) {
  return inventory.features.map((feature) => ({
    id: feature.id,
    cost: feature.cost,
    scope: feature.description,
    scenarios: feature.scenarios.map((id) => ({
      id,
      status:
        results.find((row) => row.id === id)?.status ??
        herdr.scenarios?.find((row) => row.id === id)?.status ??
        tmux.scenarios?.find((row) => row.id === id)?.status ??
        ([...scenarios.paid, ...(scenarios.herdrPaid ?? [])].some((row) => row.id === id)
          ? 'paid-not-run'
          : 'environment-not-run'),
      transports: {
        pty: results.find((row) => row.id === id)?.status ?? 'not-run',
        herdr:
          herdr.scenarios?.find((row) => row.id === id)?.status ??
          (herdr.status === 'passed' ? 'not-selected-on-herdr' : herdr.status),
        tmux:
          tmux.scenarios?.find((row) => row.id === id)?.status ??
          (tmux.status === 'passed' ? 'not-selected-on-tmux' : tmux.status),
      },
    })),
  }))
}

/** Write structured portable dogfood evidence report to the active private evidence folder. */
export function writeDogfoodReport({
  root,
  evidence,
  paid,
  scenarios,
  inventory,
  results,
  observations,
  herdr,
  tmux,
}) {
  writeFileSync(
    join(evidence, 'report.json'),
    `${JSON.stringify(
      {
        revision: spawnSync('git', ['rev-parse', 'HEAD'], {
          cwd: root,
          encoding: 'utf8',
        }).stdout.trim(),
        dirty:
          spawnSync('git', ['status', '--porcelain'], {
            cwd: root,
            encoding: 'utf8',
          }).stdout.trim() !== '',
        paid,
        runtime: { node: process.version, platform: process.platform, arch: process.arch },
        transports: { pty: 'real-installed-profile', herdr, tmux },
        featureCoverage: buildFeatureCoverage(scenarios, inventory, results, herdr, tmux),
        note: 'Scenario success is not exhaustive permutation or physical-device proof. Catalog visibility is not dispatch proof.',
        scenarios: results.map((row) => ({ ...row, steps: observations.get(row.id) ?? [] })),
        deferredPaid: paid
          ? []
          : [...scenarios.paid, ...(scenarios.herdrPaid ?? [])].map((row) => row.id),
      },
      null,
      2,
    )}\n`,
    { mode: PRIVATE_FILE_MODE },
  )
}
