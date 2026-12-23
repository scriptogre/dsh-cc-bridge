/**
 * The model catalogue built from the CLI's own model list, and the ids the CLI is given for it.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  catalogueFromModels, cliModelId, contextWindowFor, imageTierFor, inputModalitiesFor, modelFromInfo, offeredEffort, reasoningFor,
} from '../src/models.ts'
import { MODEL_INFOS } from './support/model-infos.mjs'

const CATALOGUE = catalogueFromModels(MODEL_INFOS)
const valueOf = id => CATALOGUE.find(entry => entry.id === id)

test('the catalogue follows the CLI model list, keeps concrete ids, and adds Opus 5.6 without a bridge release', () => {
  assert.deepEqual(CATALOGUE.map(entry => entry.id), [
    'claude-opus-5-6', 'claude-opus-5-5', 'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-haiku-5-5',
    'claude-fable-5-1', 'claude-haiku-4-5-20251001', 'claude-sonnet-5', 'claude-opus-5', 'claude-fable-5', 'claude-opus-4-8',
    'claude-opus-4-7', 'claude-opus-4-6',
  ])
  assert.equal(valueOf('claude-opus-5-6').name, 'Claude Opus 5.6')
  assert.equal(valueOf('claude-opus-5-6').efforts.join(), 'low,medium,high,xhigh,max')
})

test('a row for a new model needs no code change and takes the modern defaults', () => {
  const fresh = modelFromInfo({
    value: 'claude-opus-9-9', resolvedModel: 'claude-opus-9-9', displayName: 'Opus 9.9', description: 'new',
    supportsEffort: true, supportedEffortLevels: ['low', 'high'],
  })
  assert.equal(fresh.id, 'claude-opus-9-9')
  assert.equal(fresh.name, 'Claude Opus 9.9')
  assert.equal(fresh.contextWindow, 200_000)
  assert.equal(fresh.longContext, 'default')
  assert.equal(fresh.resolution, 'high')
  assert.deepEqual(fresh.efforts, ['low', 'high'])
  assert.equal(fresh.defaultEffort, 'high')
})

test('the default row and any other spelling of default are left out, aliases resolve to their wire id, and duplicates keep the first name', () => {
  assert.equal(modelFromInfo({ value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default', description: '' }), undefined)
  assert.equal(modelFromInfo({ value: 'x', resolvedModel: 'default', displayName: 'X', description: '' }), undefined)
  const rows = [
    { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus 5.6', description: '' },
    { value: 'claude-opus-5-6', resolvedModel: 'claude-opus-5-6', displayName: 'Second name', description: '' },
    { value: 'claude-sonnet-5', displayName: 'Sonnet 5', description: '' },
  ]
  assert.deepEqual(catalogueFromModels(rows).map(entry => [entry.id, entry.name]), [
    ['claude-opus-5-6', 'Claude Opus 5.6'], ['claude-sonnet-5', 'Claude Sonnet 5'],
  ])
})

test('the CLI model list supplies effort levels; a model with none advertises no effort', () => {
  assert.equal(reasoningFor(valueOf('claude-opus-5-6')).defaultEffort, 'medium')
  assert.deepEqual(reasoningFor(valueOf('claude-opus-5-6')).efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(reasoningFor(valueOf('claude-opus-4-6')).efforts.map(effort => effort.id), ['low', 'medium', 'high', 'max'])
  assert.equal(reasoningFor(valueOf('claude-haiku-4-5-20251001')), undefined)
  assert.equal(reasoningFor(undefined), undefined)
  assert.equal(offeredEffort(undefined, 'high'), undefined)
  assert.equal(offeredEffort(valueOf('claude-opus-5-6'), 'max'), 'max')
  assert.equal(offeredEffort(valueOf('claude-opus-5-6'), 'minimal'), undefined)
})

test('an unknown effort default falls back to an offered level', () => {
  const medium = modelFromInfo({ value: 'claude-opus-9-1', resolvedModel: 'claude-opus-9-1', displayName: 'Opus 9.1', description: '', supportsEffort: true, supportedEffortLevels: ['low', 'medium'] })
  assert.equal(medium.defaultEffort, 'medium')
  const low = modelFromInfo({ value: 'claude-opus-9-2', resolvedModel: 'claude-opus-9-2', displayName: 'Opus 9.2', description: '', supportsEffort: true, supportedEffortLevels: ['low'] })
  assert.equal(low.defaultEffort, 'low')
  const off = modelFromInfo({ value: 'claude-opus-9-3', resolvedModel: 'claude-opus-9-3', displayName: 'Opus 9.3', description: '', supportsEffort: false, supportedEffortLevels: ['high'] })
  assert.deepEqual(off.efforts, [])
  assert.equal(off.defaultEffort, undefined)
  const filtered = modelFromInfo({ value: 'claude-opus-9-4', resolvedModel: 'claude-opus-9-4', displayName: 'Claude Opus 9.4', description: '', supportsEffort: true, supportedEffortLevels: ['low', 'turbo'] })
  assert.deepEqual(filtered.efforts, ['low'])
  assert.equal(filtered.name, 'Claude Opus 9.4')
})

test('the CLI id and reported window follow the long-context tier', () => {
  assert.equal(cliModelId('claude-opus-5-6', false), 'claude-opus-5-6[1m]')
  assert.equal(contextWindowFor('claude-opus-5-6', false), 1_000_000)
  assert.equal(cliModelId('claude-opus-4-6', false), 'claude-opus-4-6')
  assert.equal(contextWindowFor('claude-opus-4-6', false), 200_000)
  assert.equal(cliModelId('claude-opus-4-6', true), 'claude-opus-4-6[1m]')
  assert.equal(contextWindowFor('claude-opus-4-6', true), 1_000_000)
  assert.equal(cliModelId('claude-haiku-4-5', false), 'claude-haiku-4-5')
  assert.equal(contextWindowFor('claude-haiku-4-5-20251001', true), 200_000)
  assert.equal(cliModelId('claude-unknown-9', true), 'claude-unknown-9')
  assert.equal(contextWindowFor('claude-unknown-9', true), 200_000)
})

test('an image tier is selected by model family and legacy exception', () => {
  assert.deepEqual(imageTierFor('claude-opus-5-6'), { longEdge: 2000, visualTokens: 4784 })
  assert.deepEqual(imageTierFor('claude-opus-4-6'), { longEdge: 1568, visualTokens: 1568 })
  assert.deepEqual(imageTierFor('claude-haiku-4-5-20251001'), { longEdge: 1568, visualTokens: 1568 })
  assert.deepEqual(imageTierFor('claude-unknown-9'), { longEdge: 1568, visualTokens: 1568 })
})

test('a listed model declares text and image input; an unlisted model declares none', () => {
  for (const entry of CATALOGUE) assert.deepEqual(inputModalitiesFor(entry), ['text', 'image'], entry.id)
  assert.equal(inputModalitiesFor(undefined), undefined)
})
