/**
 * The docs state facts the code owns, so each is held to the code here and cannot be left saying the old thing.
 *
 * docs/configuration.md: its long-context tiers hold the same models as MODELS, its model table holds the effort levels, defaults,
 * windows and image edges of MODELS, its two child-environment paragraphs hold the same variables as CHILD_ENV and AUTH_REDIRECTS in
 * src/adapter.ts, and its options hold the keys of BridgeConfig.
 * docs/how-it-works.md: its image paragraph holds the limits of src/images.ts and the image tiers of src/models.ts, its table of
 * reasons holds the FreshReason of src/continuity.ts, and its interrupt wait holds the one in src/session.ts.
 * docs/troubleshooting.md: it names every error code the source raises, and its QUOTA table quotes how each message of src/billing.ts begins.
 * docs/development.md: it names every npm script.
 * Every session log line the README or the docs show is a line describePlan prints.
 * Every page of docs/ that mentions usage credits says "(formerly Extra Usage)" at its first mention.
 * Every relative link in the Markdown files, written as Markdown or as an HTML href, src or srcset, points at a file, and at a heading that exists in it.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { CONTEXT_WINDOW_EXCEEDED_CODE, IMAGE_OFFLOAD_REQUIRED_CODE, QUOTA_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import { OUT_OF_EXTRA_USAGE_MESSAGE, decide } from '../src/billing.ts'
import { describePlan, fresh } from '../src/continuity.ts'
import { catalogueFromModels, imageTierFor } from '../src/models.ts'
import { MAX_REQUEST_IMAGES, MAX_REQUEST_IMAGE_BASE64_BYTES, REQUEST_IMAGE_BYTES } from '../src/images.ts'
import { MODEL_INFOS } from './support/model-infos.mjs'

const MODELS = catalogueFromModels(MODEL_INFOS)

const ROOT = join(import.meta.dirname, '..')
const read = (...path) => readFileSync(join(ROOT, ...path), 'utf8')

const README = read('README.md')
const CONFIGURATION = read('docs', 'configuration.md')
const HOW_IT_WORKS = read('docs', 'how-it-works.md')
const TROUBLESHOOTING = read('docs', 'troubleshooting.md')
const DEVELOPMENT = read('docs', 'development.md')
const ADAPTER = read('src', 'adapter.ts')
const CONFIG_SOURCE = read('src', 'config.ts')
const CONTINUITY = read('src', 'continuity.ts')
const SESSION = read('src', 'session.ts')
const SCRIPTS = JSON.parse(read('package.json')).scripts

const shortName = entry => entry.name.replace(/^Claude /, '')
const CATALOGUE = MODELS.map(shortName)

const expectMatch = (text, pattern, what) => {
  const found = text.match(pattern)
  if (found === null) throw new Error(`the document no longer has ${what}`)
  return found[1]
}

/** "Opus 5 to 4.7" is a run of the catalogue; "Sonnet 5 and 5.5" repeats the family; anything else must be a single "Family N". */
const namesIn = clause => {
  const names = new Set()
  for (const [, family, first, last] of clause.matchAll(/(\w+) ([\d.]+) to ([\d.]+)/g)) {
    const from = CATALOGUE.indexOf(`${family} ${first}`)
    const to = CATALOGUE.indexOf(`${family} ${last}`)
    for (const name of CATALOGUE.slice(from, to + 1)) if (name.startsWith(`${family} `)) names.add(name)
  }
  let family
  for (const token of clause.replace(/(\w+) ([\d.]+) to ([\d.]+)/g, '').split(/,|\band\b/).map(part => part.trim()).filter(Boolean)) {
    const parts = token.match(/^(?:(Fable|Opus|Sonnet|Haiku) )?([\d.]+)$/)
    if (parts === null) {
      names.add(`unparsed "${token}"`)
      continue
    }
    family = parts[1] ?? family
    names.add(`${family} ${parts[2]}`)
  }
  return names
}

const tierProblems = document => {
  const lines = document.split('\n')
  const start = lines.findIndex(line => line.includes('# Also ask for the 1M window'))
  const end = lines.findIndex((line, index) => index > start && /^\s*longContext:/.test(line))
  if (start === -1 || end === -1) throw new Error('the document no longer has the longContext comment block')
  const block = lines.slice(start, end).map(line => line.replace(/^\s*#\s?/, '')).join(' ')
  const sentences = block.split(/\.(?=\s[A-Z])/).map(sentence => sentence.trim())
  const tiers = {
    'opt-in': namesIn(expectMatch(sentences.find(sentence => sentence.startsWith('Also ask for the 1M window')) ?? '', /on (.*?), where/, 'the opt-in sentence')),
    default: namesIn(expectMatch(sentences.find(sentence => sentence.endsWith('get 1M without this')) ?? '', /^(.*) get 1M without this$/, 'the default sentence')),
    none: namesIn(expectMatch(sentences.find(sentence => /stays? at 200K\.?$/.test(sentence)) ?? '', /^(.*) stays? at 200K/, 'the 200K sentence')),
  }
  const problems = []
  for (const entry of MODELS) {
    const where = Object.keys(tiers).filter(tier => tiers[tier].has(shortName(entry)))
    if (where.length !== 1) problems.push(`${shortName(entry)} is in ${where.length === 0 ? 'no tier' : where.join(' and ')}; MODELS says ${entry.longContext}`)
    else if (where[0] !== entry.longContext) problems.push(`${shortName(entry)} is ${where[0]} in the document; MODELS says ${entry.longContext}`)
  }
  for (const name of Object.values(tiers).flatMap(names => [...names])) {
    if (!CATALOGUE.includes(name)) problems.push(`the document names ${name}, which MODELS does not list`)
  }
  const longContext = lines.find(line => line.startsWith('**Long context.**'))
  if (longContext === undefined) throw new Error('the document no longer has the Long context paragraph')
  const never = namesIn(expectMatch(longContext.split(/\.(?=\s[A-Z])/).find(sentence => sentence.includes('never for')) ?? '', /never for (.*?)\.?$/, 'the "never for" clause of the Long context paragraph'))
  const none = MODELS.filter(entry => entry.longContext === 'none').map(shortName)
  if ([...never].sort().join('|') !== [...none].sort().join('|')) {
    problems.push(`the Long context paragraph says never ${[...never].join(', ')}; MODELS has none for ${none.join(', ')}`)
  }
  return problems
}

const replaced = (text, edits) => edits.reduce((current, [from, to]) => {
  assert.ok(current.includes(from), `the text no longer contains "${from}", so this mutation tests nothing`)
  return current.replace(from, to)
}, text)

const mutatedIn = document => (...edits) => replaced(document, edits)
const mutatedReadme = mutatedIn(README)
const mutatedConfiguration = mutatedIn(CONFIGURATION)
const mutatedHowItWorks = mutatedIn(HOW_IT_WORKS)
const mutatedTroubleshooting = mutatedIn(TROUBLESHOOTING)
const mutatedDevelopment = mutatedIn(DEVELOPMENT)
const mutatedAdapter = mutatedIn(ADAPTER)

/** The adapter keeps both consts private, so the test reads their literals; a literal it cannot find or read throws instead of leaving the check with nothing to hold. */
const entriesOf = (source, literal, entry, what) => {
  const block = source.match(literal)
  if (block === null) throw new Error(`src/adapter.ts no longer has ${what}`)
  const entries = block[1].split('\n').map(line => line.trim()).filter(Boolean).map(line => {
    const found = line.match(entry)
    if (found === null) throw new Error(`${what} has a line this test cannot read: ${line}`)
    return found.slice(1)
  })
  if (entries.length === 0) throw new Error(`${what} has no entries`)
  return entries
}

const childEnvOf = source => entriesOf(source, /^const CHILD_ENV = \{\n([\s\S]*?)^\}$/m, /^([A-Z][A-Z0-9_]*): '([^']*)',?$/, 'the CHILD_ENV literal')
const authRedirectsOf = source => entriesOf(source, /^const AUTH_REDIRECTS = \[\n([\s\S]*?)^\] as const$/m, /^'([A-Z][A-Z0-9_]*)',?$/, 'the AUTH_REDIRECTS literal').map(([name]) => name)

const paragraphStarting = (document, start) => {
  const paragraph = document.split('\n').find(line => line.startsWith(start))
  if (paragraph === undefined) throw new Error(`the document no longer has the paragraph starting "${start}"`)
  return paragraph
}

/** Every `NAME=value` the child is started with is in the paragraph, and the paragraph names no variable CHILD_ENV lacks. */
const childEnvProblems = (document, source) => {
  const paragraph = paragraphStarting(document, 'Some decisions are taken for you')
  const pairs = childEnvOf(source)
  const problems = pairs
    .filter(([name, value]) => !paragraph.includes(`\`${name}=${value}\``))
    .map(([name, value]) => `the paragraph does not name ${name}=${value}`)
  for (const [, name] of paragraph.matchAll(/`([A-Z][A-Z0-9_]*)=[^`]*`/g)) {
    if (!pairs.some(([key]) => key === name)) problems.push(`the paragraph names ${name}, which CHILD_ENV does not set`)
  }
  return problems
}

/** Every variable AUTH_REDIRECTS removes is in the paragraph, and the paragraph names no variable it leaves in. */
const authRedirectsProblems = (document, source) => {
  const paragraph = paragraphStarting(document, 'The variables that would move the child onto a different account')
  const names = authRedirectsOf(source)
  const problems = names
    .filter(name => !paragraph.includes(`\`${name}\``))
    .map(name => `the paragraph does not name ${name}`)
  for (const [, name] of paragraph.matchAll(/`([A-Z][A-Z0-9_]*)`/g)) {
    if (!names.includes(name)) problems.push(`the paragraph names ${name}, which AUTH_REDIRECTS does not remove`)
  }
  return problems
}

test('the configuration tiers and the Long context paragraph hold exactly the models MODELS puts in each tier', () => {
  assert.deepEqual(tierProblems(CONFIGURATION), [])
})

test('a model moved to opt-in in the document while MODELS keeps it default is reported', () => {
  const problems = tierProblems(mutatedConfiguration(['Opus 4.6, where', 'Opus 4.6 and Haiku 5.5, where']))
  assert.deepEqual(problems, ['Haiku 5.5 is in opt-in and default; MODELS says default'])
})

test('a model dropped from the tiers is reported', () => {
  const problems = tierProblems(mutatedConfiguration(['Haiku 5.5, Fable 5.2', 'Fable 5.2']))
  assert.deepEqual(problems, ['Haiku 5.5 is in no tier; MODELS says default'])
})

test('a model the document names and MODELS does not list is reported', () => {
  const problems = tierProblems(mutatedConfiguration(['Haiku 4.5 stays at 200K.', 'Haiku 4.5 and Haiku 9 stay at 200K.']))
  assert.deepEqual(problems, ['the document names Haiku 9, which MODELS does not list'])
})

test('a model in the wrong tier is reported', () => {
  const problems = tierProblems(mutatedConfiguration(['Fable 5.1, Fable 5, Opus 5', 'Fable 5.1, Opus 5'], ['Haiku 4.5 stays at 200K.', 'Fable 5 and Haiku 4.5 stay at 200K.']))
  assert.deepEqual(problems, ['Fable 5 is none in the document; MODELS says default'])
})

test('the Long context paragraph naming a different never set than the none tier is reported', () => {
  const problems = tierProblems(mutatedConfiguration(['never for Haiku 4.5', 'never for Haiku 4.5 and Opus 4.6']))
  assert.deepEqual(problems, ['the Long context paragraph says never Haiku 4.5, Opus 4.6; MODELS has none for Haiku 4.5'])
})

test('the paragraph names every variable CHILD_ENV starts the child with, at the value set', () => {
  assert.deepEqual(childEnvProblems(CONFIGURATION, ADAPTER), [])
})

test('a variable added to CHILD_ENV and not named in the document is reported', () => {
  const source = mutatedAdapter(["  CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',\n", "  CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',\n  DISABLE_TELEMETRY: '1',\n"])
  assert.deepEqual(childEnvProblems(CONFIGURATION, source), ['the paragraph does not name DISABLE_TELEMETRY=1'])
})

test('a variable dropped from the paragraph is reported', () => {
  const document = mutatedConfiguration([' and `DISABLE_AUTO_COMPACT=1`', ''])
  assert.deepEqual(childEnvProblems(document, ADAPTER), ['the paragraph does not name DISABLE_AUTO_COMPACT=1'])
})

test('a value the paragraph gives differently from CHILD_ENV is reported', () => {
  const document = mutatedConfiguration(['`DISABLE_AUTO_COMPACT=1`', '`DISABLE_AUTO_COMPACT=0`'])
  assert.deepEqual(childEnvProblems(document, ADAPTER), ['the paragraph does not name DISABLE_AUTO_COMPACT=1'])
})

test('a variable the paragraph names and CHILD_ENV no longer sets is reported', () => {
  const source = mutatedAdapter(["  DISABLE_AUTO_COMPACT: '1',\n", ''])
  assert.deepEqual(childEnvProblems(CONFIGURATION, source), ['the paragraph names DISABLE_AUTO_COMPACT, which CHILD_ENV does not set'])
})

test('a CHILD_ENV literal that is missing, unreadable or empty throws instead of holding nothing', () => {
  assert.throws(() => childEnvProblems(CONFIGURATION, mutatedAdapter(['const CHILD_ENV = {', 'const CHILD_ENVIRONMENT = {'])), /no longer has the CHILD_ENV literal/)
  assert.throws(() => childEnvProblems(CONFIGURATION, mutatedAdapter(["  DISABLE_AUTO_COMPACT: '1',", '  DISABLE_AUTO_COMPACT: flag,'])), /cannot read: DISABLE_AUTO_COMPACT: flag,/)
  assert.throws(() => childEnvProblems(CONFIGURATION, mutatedAdapter([/const CHILD_ENV = \{[^}]*\}/.exec(ADAPTER)[0], 'const CHILD_ENV = {\n}'])), /has no entries/)
})

test('the paragraph names every variable AUTH_REDIRECTS removes and no other', () => {
  assert.deepEqual(authRedirectsProblems(CONFIGURATION, ADAPTER), [])
})

test('a variable added to AUTH_REDIRECTS and not named in the document is reported', () => {
  const source = mutatedAdapter(["  'CLAUDE_CODE_USE_VERTEX',\n", "  'CLAUDE_CODE_USE_VERTEX',\n  'CLAUDE_CODE_USE_FOUNDRY',\n"])
  assert.deepEqual(authRedirectsProblems(CONFIGURATION, source), ['the paragraph does not name CLAUDE_CODE_USE_FOUNDRY'])
})

test('a variable dropped from the paragraph on account redirects is reported', () => {
  const document = mutatedConfiguration(['`CLAUDE_CODE_USE_BEDROCK` and `CLAUDE_CODE_USE_VERTEX`', '`CLAUDE_CODE_USE_BEDROCK`'])
  assert.deepEqual(authRedirectsProblems(document, ADAPTER), ['the paragraph does not name CLAUDE_CODE_USE_VERTEX'])
})

test('a variable the paragraph names and AUTH_REDIRECTS no longer removes is reported', () => {
  const source = mutatedAdapter(["  'ANTHROPIC_AUTH_TOKEN',\n", ''])
  assert.deepEqual(authRedirectsProblems(CONFIGURATION, source), ['the paragraph names ANTHROPIC_AUTH_TOKEN, which AUTH_REDIRECTS does not remove'])
})

test('an AUTH_REDIRECTS literal that is missing or unreadable throws instead of holding nothing', () => {
  assert.throws(() => authRedirectsProblems(CONFIGURATION, mutatedAdapter(['const AUTH_REDIRECTS = [', 'const REDIRECTS = ['])), /no longer has the AUTH_REDIRECTS literal/)
  assert.throws(() => authRedirectsProblems(CONFIGURATION, mutatedAdapter(["  'ANTHROPIC_BASE_URL',", '  ANTHROPIC_BASE_URL,'])), /cannot read: ANTHROPIC_BASE_URL,/)
})

test('a document without either child-environment paragraph throws instead of holding nothing', () => {
  assert.throws(() => childEnvProblems(mutatedConfiguration(['Some decisions are taken for you', 'Some decisions are made for you']), ADAPTER), /no longer has the paragraph starting "Some decisions are taken for you"/)
  assert.throws(() => authRedirectsProblems(mutatedConfiguration(['The variables that would move the child onto a different account', 'The variables that would move the child']), ADAPTER), /no longer has the paragraph starting "The variables that would move the child onto a different account"/)
})

const MIB = 1024 * 1024

/** The sizes and counts the images paragraph states are the constants the bridge asks dsh for, and the models it gives the smaller edge are the standard-resolution ones. */
const imageProblems = document => {
  const paragraph = paragraphStarting(document, '**Image limits.**')
  const edges = expectMatch(paragraph, /(long edge of \d+ px, or \d+ px on .*?, and to [\d.]+ MiB)/, 'the long-edge sentence')
  const [, high, standard, models, mib] = edges.match(/long edge of (\d+) px, or (\d+) px on (.*?), and to ([\d.]+) MiB/)
  const carried = expectMatch(paragraph, /(at most \d+ images and \d+ MiB of base64)/, 'the request limits')
  const [, images, base64] = carried.match(/at most (\d+) images and (\d+) MiB of base64/)
  const problems = []
  const highEdge = imageTierFor(MODELS.find(entry => entry.resolution === 'high').id).longEdge
  const standardEdge = imageTierFor(MODELS.find(entry => entry.resolution === 'standard').id).longEdge
  if (Number(high) !== highEdge) problems.push(`the document says a long edge of ${high} px; the high tier asks for ${highEdge}`)
  if (Number(standard) !== standardEdge) problems.push(`the document says ${standard} px on the standard models; the tier asks for ${standardEdge}`)
  const named = [...namesIn(models)].sort().join(', ')
  const standardModels = MODELS.filter(entry => entry.resolution === 'standard').map(shortName).sort().join(', ')
  if (named !== standardModels) problems.push(`the document gives ${named} the smaller edge; MODELS has ${standardModels}`)
  if (Number(mib) * MIB !== REQUEST_IMAGE_BYTES) problems.push(`the document says ${mib} MiB per image; the bridge asks for ${REQUEST_IMAGE_BYTES} bytes`)
  if (Number(images) !== MAX_REQUEST_IMAGES) problems.push(`the document says ${images} images; the bridge allows ${MAX_REQUEST_IMAGES}`)
  if (Number(base64) * MIB !== MAX_REQUEST_IMAGE_BASE64_BYTES) problems.push(`the document says ${base64} MiB of base64; the bridge allows ${MAX_REQUEST_IMAGE_BASE64_BYTES} bytes`)
  return problems
}

test('the images paragraph states the sizes, the models of the smaller tier and the request limits the bridge uses', () => {
  assert.deepEqual(imageProblems(HOW_IT_WORKS), [])
})

test('an image size, tier model or request limit the document states differently from the bridge is reported', () => {
  assert.deepEqual(imageProblems(mutatedHowItWorks(['long edge of 2000 px, or', 'long edge of 2576 px, or'])), ['the document says a long edge of 2576 px; the high tier asks for 2000'])
  assert.deepEqual(imageProblems(mutatedHowItWorks(['or 1568 px on', 'or 1500 px on'])), ['the document says 1500 px on the standard models; the tier asks for 1568'])
  assert.deepEqual(imageProblems(mutatedHowItWorks(['Opus 4.6 and Haiku 4.5, and to', 'Opus 4.6, and to'])), ['the document gives Opus 4.6 the smaller edge; MODELS has Haiku 4.5, Opus 4.6'])
  assert.deepEqual(imageProblems(mutatedHowItWorks(['and to 3.75 MiB', 'and to 5 MiB'])), [`the document says 5 MiB per image; the bridge asks for ${REQUEST_IMAGE_BYTES} bytes`])
  assert.deepEqual(imageProblems(mutatedHowItWorks(['at most 100 images', 'at most 20 images'])), ['the document says 20 images; the bridge allows 100'])
  assert.deepEqual(imageProblems(mutatedHowItWorks(['and 20 MiB of base64', 'and 10 MiB of base64'])), [`the document says 10 MiB of base64; the bridge allows ${MAX_REQUEST_IMAGE_BASE64_BYTES} bytes`])
})

test('a document without the images paragraph or its sentences throws instead of holding nothing', () => {
  assert.throws(() => imageProblems(mutatedHowItWorks(['**Image limits.**', '**Pictures.**'])), /no longer has the paragraph starting "\*\*Image limits\.\*\*"/)
  assert.throws(() => imageProblems(mutatedHowItWorks(['long edge of', 'edge of'])), /no longer has the long-edge sentence/)
  assert.throws(() => imageProblems(mutatedHowItWorks(['at most 100 images', 'at most a hundred images'])), /no longer has the request limits/)
})

const WINDOW_CELL = { default: 'by default', 'opt-in': 'with `longContext`', none: 'never' }

/** One row of the model table per catalogue model, each cell the value MODELS holds. */
const modelTableProblems = document => {
  const rows = document.split('\n').filter(line => /^\| .*\| `claude-[\w-]+` \|/.test(line))
    .map(line => line.split('|').slice(1, -1).map(cell => cell.trim()))
  if (rows.length === 0) throw new Error('the document no longer has the model table')
  const problems = []
  for (const entry of MODELS) {
    const row = rows.find(cells => cells[1] === `\`${entry.id}\``)
    if (row === undefined) {
      problems.push(`the table has no row for ${entry.id}`)
      continue
    }
    const expected = [
      shortName(entry),
      `\`${entry.id}\``,
      entry.efforts.length === 0 ? 'none' : entry.efforts.join(', '),
      entry.defaultEffort ?? 'none',
      WINDOW_CELL[entry.longContext],
      `${imageTierFor(entry.id).longEdge} px`,
    ]
    for (const [index, column] of ['name', 'id', 'effort levels', 'default effort', '1M window', 'image long edge'].entries()) {
      if (row[index] !== expected[index]) problems.push(`${entry.id} has ${column} "${row[index]}" in the table; MODELS has "${expected[index]}"`)
    }
  }
  for (const [, id] of rows) {
    if (!MODELS.some(entry => `\`${entry.id}\`` === id)) problems.push(`the table has a row for ${id}, which MODELS does not list`)
  }
  return problems
}

test('the model table holds the effort levels, defaults, windows and image edges of every model in MODELS', () => {
  assert.deepEqual(modelTableProblems(CONFIGURATION), [])
})

test('a model table cell that differs from MODELS, a missing row or an extra row is reported', () => {
  assert.deepEqual(modelTableProblems(mutatedConfiguration(['| low, medium, high, max | high | with `longContext` | 1568 px |', '| low, medium, high, xhigh, max | high | with `longContext` | 1568 px |'])),
    ['claude-opus-4-6 has effort levels "low, medium, high, xhigh, max" in the table; MODELS has "low, medium, high, max"'])
  assert.deepEqual(modelTableProblems(mutatedConfiguration(['| medium | by default | 2000 px |\n| Opus 5.5', '| high | by default | 2000 px |\n| Opus 5.5'])),
    ['claude-opus-5-6 has default effort "high" in the table; MODELS has "medium"'])
  assert.deepEqual(modelTableProblems(mutatedConfiguration(['| high | by default | 2000 px |\n| Opus 4.8', '| high | never | 2000 px |\n| Opus 4.8'])),
    ['claude-fable-5 has 1M window "never" in the table; MODELS has "by default"'])
  assert.deepEqual(modelTableProblems(mutatedConfiguration(['| none | none | never | 1568 px |', '| none | none | never | 2000 px |'])),
    ['claude-haiku-4-5-20251001 has image long edge "2000 px" in the table; MODELS has "1568 px"'])
  assert.deepEqual(modelTableProblems(mutatedConfiguration(['| Haiku 4.5 | `claude-haiku-4-5-20251001` | none | none | never | 1568 px |\n', ''])),
    ['the table has no row for claude-haiku-4-5-20251001'])
  assert.deepEqual(modelTableProblems(mutatedConfiguration(['| Haiku 4.5 | `claude-haiku-4-5-20251001` | none | none | never | 1568 px |\n', '| Haiku 4.5 | `claude-haiku-4-5-20251001` | none | none | never | 1568 px |\n| Haiku 9 | `claude-haiku-9` | none | none | never | 1568 px |\n'])),
    ['the table has a row for `claude-haiku-9`, which MODELS does not list'])
})

test('a document without the model table throws instead of holding nothing', () => {
  assert.throws(() => modelTableProblems('# Nothing here\n'), /no longer has the model table/)
})

/** The keys of BridgeConfig, the options table and the example in docs/configuration.md name the same four options. */
const optionProblems = (document, configSource) => {
  const keys = [...configSource.matchAll(/^ {2}(\w+)\?: /gm)].map(found => found[1])
  if (keys.length === 0) throw new Error('src/config.ts no longer has any option')
  const section = expectMatch(document, /^## Options\n([\s\S]*?)^## /m, 'the Options section')
  const table = [...section.matchAll(/^\| `(\w+)` \|/gm)].map(found => found[1])
  const example = expectMatch(section, /^```yaml\n([\s\S]*?)^```/m, 'the YAML example')
  const written = [...example.matchAll(/^ {4}(\w+): /gm)].map(found => found[1])
  const problems = []
  for (const [where, names] of [['options table', table], ['example', written]]) {
    for (const key of keys.filter(key => !names.includes(key))) problems.push(`the ${where} does not name ${key}`)
    for (const name of names.filter(name => !keys.includes(name))) problems.push(`the ${where} names ${name}, which BridgeConfig does not have`)
  }
  return problems
}

test('the options table and the example name every option BridgeConfig has, and no other', () => {
  assert.deepEqual(optionProblems(CONFIGURATION, CONFIG_SOURCE), [])
})

test('an option added to BridgeConfig or named only in the document is reported', () => {
  assert.deepEqual(optionProblems(CONFIGURATION, CONFIG_SOURCE.replace('  cwd?: string\n', '  cwd?: string\n  retries?: number\n')),
    ['the options table does not name retries', 'the example does not name retries'])
  assert.deepEqual(optionProblems(mutatedConfiguration(['| `allowExtraUsage` | boolean', '| `allowExtraBill` | boolean']), CONFIG_SOURCE),
    ['the options table does not name allowExtraUsage', 'the options table names allowExtraBill, which BridgeConfig does not have'])
  assert.deepEqual(optionProblems(mutatedConfiguration(['    cwd: /home/you/project', '    workdir: /home/you/project']), CONFIG_SOURCE),
    ['the example does not name cwd', 'the example names workdir, which BridgeConfig does not have'])
})

test('a document or source without the options throws instead of holding nothing', () => {
  assert.throws(() => optionProblems(CONFIGURATION, 'export interface BridgeConfig {}\n'), /no longer has any option/)
  assert.throws(() => optionProblems(mutatedConfiguration(['## Options', '## Settings']), CONFIG_SOURCE), /no longer has the Options section/)
})

/** Every npm script in package.json is named in the first column of the scripts table, and the table names no other. */
const scriptProblems = (document, scripts) => {
  const section = expectMatch(document, /^## Scripts\n([\s\S]*?)^## /m, 'the Scripts section')
  const named = [...section.matchAll(/^\| `npm (?:run )?([\w:-]+)[^`]*` \|/gm)].map(found => found[1])
  const problems = Object.keys(scripts).filter(name => !named.includes(name)).map(name => `the table does not name the ${name} script`)
  for (const name of named.filter(name => !(name in scripts))) problems.push(`the table names the ${name} script, which package.json does not have`)
  return problems
}

test('the scripts table names every npm script in package.json, and no other', () => {
  assert.deepEqual(scriptProblems(DEVELOPMENT, SCRIPTS), [])
})

test('a script added to package.json or named only in the table is reported', () => {
  assert.deepEqual(scriptProblems(DEVELOPMENT, { ...SCRIPTS, bench: 'node bench.mjs' }), ['the table does not name the bench script'])
  assert.deepEqual(scriptProblems(mutatedDevelopment(['| `npm run lint` |', '| `npm run linting` |']), SCRIPTS),
    ['the table does not name the lint script', 'the table names the linting script, which package.json does not have'])
})

test('a document without the scripts table throws instead of holding nothing', () => {
  assert.throws(() => scriptProblems(mutatedDevelopment(['## Scripts', '## Commands']), SCRIPTS), /no longer has the Scripts section/)
})

/** The codes the source raises: its quoted code literals, minus the variable names AUTH_REDIRECTS lists, plus the codes it takes from dsh-llm. */
const raisedCodes = () => {
  const redirects = authRedirectsOf(ADAPTER)
  const literals = readdirSync(join(ROOT, 'src')).filter(file => file.endsWith('.ts'))
    .flatMap(file => [...read('src', file).matchAll(/'([A-Z][A-Z_]+)'/g)].map(found => found[1]))
    .filter(name => !redirects.includes(name))
  return [...new Set([...literals, QUOTA_EXCEEDED_CODE, CONTEXT_WINDOW_EXCEEDED_CODE, IMAGE_OFFLOAD_REQUIRED_CODE])].sort()
}

const codeProblems = (document, codes) => codes.filter(code => !document.includes(`\`${code}\``)).map(code => `the document does not name ${code}`)

test('troubleshooting names every error code the source raises', () => {
  const codes = raisedCodes()
  for (const code of ['AUTH', 'UNKNOWN', 'QUOTA', 'CONTEXT_WINDOW_EXCEEDED', 'STREAM_CLOSED', 'UNSUPPORTED_REASONING_EFFORT', 'UNSUPPORTED_CONTENT', 'IMAGE_OFFLOAD_REQUIRED', 'MALFORMED_RESPONSE', 'INVALID_REQUEST']) {
    assert.ok(codes.includes(code), `${code} is no longer raised, so this test does not hold it`)
  }
  assert.deepEqual(codeProblems(TROUBLESHOOTING, codes), [])
})

test('an error code the document does not name is reported', () => {
  assert.deepEqual(codeProblems(TROUBLESHOOTING.replaceAll('`STREAM_CLOSED`', 'STREAM_CLOSED'), raisedCodes()), ['the document does not name STREAM_CLOSED'])
  assert.deepEqual(codeProblems(TROUBLESHOOTING, [...raisedCodes(), 'SOMETHING_NEW']), ['the document does not name SOMETHING_NEW'])
})

/** The messages the billing guard writes itself, as the QUOTA table must quote them. The CLI's and the API's own texts are not the bridge's to change. */
const billingMessages = () => [
  ...['billed', 'would-bill', 'exhausted'].map(state => decide(state, false, undefined).message),
  OUT_OF_EXTRA_USAGE_MESSAGE,
]

const quotaMessageProblems = (document, messages) => {
  const section = expectMatch(document, /\n## QUOTA\n([\s\S]*?)\n## /, 'the QUOTA section')
  const quoted = [...section.matchAll(/^\| `([^`]+)` \|/gm)].map(found => found[1])
  return messages.filter(message => !quoted.some(start => message.startsWith(start)))
    .map(message => `the QUOTA table does not quote how "${message.slice(0, 48)}" begins`)
}

test('the QUOTA table quotes how every billing message begins', () => {
  assert.equal(billingMessages().length, 4)
  assert.deepEqual(quotaMessageProblems(TROUBLESHOOTING, billingMessages()), [])
})

test('a QUOTA row that no longer matches the billing message is reported', () => {
  assert.deepEqual(quotaMessageProblems(mutatedTroubleshooting(['`Usage credits are paying for this request', '`Extra Usage is paying for this request']), billingMessages()),
    ['the QUOTA table does not quote how "Usage credits are paying for this request instea" begins'])
})

/** Every reason a call can go fresh, from the FreshReason type: a plain reason is named in backticks, a templated one by its prefix. */
const reasonProblems = (document, source) => {
  const block = expectMatch(source, /export type FreshReason =([\s\S]*?)\n\n/, 'the FreshReason type')
  const plain = [...block.matchAll(/'([a-z][a-z-]*)'/g)].map(found => found[1])
  const prefixes = [...block.matchAll(/`([a-z][a-z-]*):\$\{\w+\}`/g)].map(found => found[1])
  if (plain.length === 0 || prefixes.length === 0) throw new Error('the FreshReason type has no plain reason or no templated one')
  return [
    ...plain.filter(reason => !document.includes(`\`${reason}\``)).map(reason => `the document does not name the ${reason} reason`),
    ...prefixes.filter(prefix => !document.includes(`\`${prefix}:<`)).map(prefix => `the document does not name the ${prefix} reason`),
  ]
}

test('the table of reasons names every reason a call can go fresh', () => {
  assert.deepEqual(reasonProblems(HOW_IT_WORKS, CONTINUITY), [])
})

test('a reason added to FreshReason or dropped from the document is reported', () => {
  assert.deepEqual(reasonProblems(HOW_IT_WORKS, CONTINUITY.replace("| 'miss-fallback'", "| 'miss-fallback' | 'brand-new'")), ['the document does not name the brand-new reason'])
  assert.deepEqual(reasonProblems(HOW_IT_WORKS, CONTINUITY.replace('| `chain-mismatch:${number}`', '| `chain-mismatch:${number}` | `epoch-mismatch:${number}`')), ['the document does not name the epoch-mismatch reason'])
  assert.deepEqual(reasonProblems(mutatedHowItWorks(['| `tail-empty` |', '| `tail-none` |']), CONTINUITY), ['the document does not name the tail-empty reason'])
  assert.deepEqual(reasonProblems(mutatedHowItWorks(['| `chain-mismatch:<n>` |', '| `chain-mismatch` |']), CONTINUITY), ['the document does not name the chain-mismatch reason'])
})

test('a source without the FreshReason type throws instead of holding nothing', () => {
  assert.throws(() => reasonProblems(HOW_IT_WORKS, CONTINUITY.replace('export type FreshReason =', 'export type Reason =')), /no longer has the FreshReason type/)
})

const WORD_SECONDS = { three: 3, four: 4, five: 5, ten: 10 }

/** The wait the document gives for an interrupt is the one session.ts uses. */
const interruptProblems = (document, source) => {
  const milliseconds = Number(expectMatch(source, /INTERRUPT_TIMEOUT_MS = ([\d_]+)/, 'INTERRUPT_TIMEOUT_MS').replaceAll('_', ''))
  const stated = expectMatch(document, /waits up to (\w+) seconds/, 'the interrupt wait')
  return WORD_SECONDS[stated] * 1000 === milliseconds ? [] : [`the document waits ${stated} seconds; session.ts waits ${milliseconds / 1000}`]
}

test('the interrupt wait the document states is the one session.ts applies', () => {
  assert.deepEqual(interruptProblems(HOW_IT_WORKS, SESSION), [])
})

test('an interrupt wait that differs from session.ts is reported', () => {
  assert.deepEqual(interruptProblems(mutatedHowItWorks(['waits up to five seconds', 'waits up to ten seconds']), SESSION), ['the document waits ten seconds; session.ts waits 5'])
  assert.deepEqual(interruptProblems(HOW_IT_WORKS, SESSION.replace('INTERRUPT_TIMEOUT_MS = 5_000', 'INTERRUPT_TIMEOUT_MS = 3_000')), ['the document waits five seconds; session.ts waits 3'])
  assert.throws(() => interruptProblems(mutatedHowItWorks(['waits up to five seconds', 'waits briefly']), SESSION), /no longer has the interrupt wait/)
})

const LOG_LINE = /^claude-bridge session: mode=(\w+) reason=(\S+?)(?: from=(\d+))? session=(\w{8})$/

const logLinesIn = document => document.split('\n').map(line => line.trim()).filter(line => line.startsWith('claude-bridge session: '))

/** A log line the document shows is rebuilt through describePlan and must come out the same. */
const logLineProblems = document => {
  const lines = logLinesIn(document)
  if (lines.length === 0) throw new Error('the document no longer shows a session log line')
  return lines.flatMap(line => {
    const found = LOG_LINE.exec(line)
    if (found === null) return [`cannot read the log line "${line}"`]
    const [, mode, reason, from, key] = found
    const plan = mode === 'fresh' ? fresh(reason) : { mode, reason, record: { seen: { length: Number(from) } } }
    const printed = describePlan(plan, `0000${key}`)
    return printed === line ? [] : [`the document shows "${line}"; describePlan prints "${printed}"`]
  })
}

test('every session log line the README and the docs show is one describePlan prints', () => {
  for (const document of [README, HOW_IT_WORKS, TROUBLESHOOTING]) assert.deepEqual(logLineProblems(document), [])
})

test('a log line that describePlan would not print is reported', () => {
  assert.deepEqual(logLineProblems(mutatedHowItWorks(['mode=resume reason=prefix from=14 session=a1b2c3d4', 'mode=resume reason=prefix session=a1b2c3d4'])),
    ['the document shows "claude-bridge session: mode=resume reason=prefix session=a1b2c3d4"; describePlan prints "claude-bridge session: mode=resume reason=prefix from=NaN session=a1b2c3d4"'])
  assert.deepEqual(logLineProblems(mutatedTroubleshooting(['mode=fresh reason=fingerprint:tools session=a1b2c3d4', 'mode=fresh reason=fingerprint:tools from=3 session=a1b2c3d4'])),
    ['the document shows "claude-bridge session: mode=fresh reason=fingerprint:tools from=3 session=a1b2c3d4"; describePlan prints "claude-bridge session: mode=fresh reason=fingerprint:tools session=a1b2c3d4"'])
  assert.deepEqual(logLineProblems(mutatedReadme(['session=a1b2c3d4\n```', 'sess=a1b2c3d4\n```'])),
    ['cannot read the log line "claude-bridge session: mode=resume reason=prefix from=14 sess=a1b2c3d4"'])
  assert.throws(() => logLineProblems('no log line here\n'), /no longer shows a session log line/)
})

const slugOf = heading => heading.toLowerCase().replaceAll('`', '').replace(/[^\w\s-]/g, '').trim().replaceAll(' ', '-')

/** The headings of a Markdown text, outside fenced code, as the anchors GitHub gives them. */
const anchorsIn = text => {
  let fenced = false
  const anchors = []
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) fenced = !fenced
    else if (!fenced) {
      const heading = /^#{1,6}\s+(.*)$/.exec(line)
      if (heading !== null) anchors.push(slugOf(heading[1]))
    }
  }
  return anchors
}

const markdownFiles = () => [
  'README.md', 'CHANGELOG.md',
  ...['docs', 'specs'].flatMap(directory => readdirSync(join(ROOT, directory), { recursive: true })
    .filter(path => path.endsWith('.md')).map(path => join(directory, path))),
]

const RAW_BASE = 'https://raw.githubusercontent.com/LocalhostRonin/dsh-cc-bridge/main/'

/** Every relative link of a Markdown file, in Markdown or in an HTML href or src, points at something that exists, and an anchor at a heading in that file. The README's banner is an absolute raw URL, because npm shows the README with no base to resolve a relative path against; it must name a file in this repo. */
const linkProblems = (file, text) => {
  const problems = []
  for (const [, target] of [...text.matchAll(/\]\(([^)\s]+)\)/g), ...text.matchAll(/\b(?:href|srcset|src)="([^"]+)"/g)]) {
    const raw = target.startsWith(RAW_BASE)
    if (!raw && /^[a-z][a-z0-9+.-]*:/i.test(target)) continue
    const [path, anchor] = raw ? [target.slice(RAW_BASE.length)] : target.split('#')
    const resolved = raw ? join(ROOT, path) : path === '' ? join(ROOT, file) : resolve(dirname(join(ROOT, file)), path)
    if (!existsSync(resolved)) {
      problems.push(`${file} links to ${target}, which does not exist`)
      continue
    }
    if (anchor === undefined || !resolved.endsWith('.md')) continue
    const own = path === '' ? text : readFileSync(resolved, 'utf8')
    if (!anchorsIn(own).includes(anchor)) problems.push(`${file} links to ${target}, but ${relative(ROOT, resolved)} has no such heading`)
  }
  return problems
}

test('every relative link in the Markdown files points at a file and a heading that exist', () => {
  const files = markdownFiles()
  assert.ok(files.length >= 14, `only ${files.length} Markdown files found`)
  for (const file of files) assert.deepEqual(linkProblems(file, read(file)), [])
})

test('a link to a missing file or a missing heading is reported', () => {
  assert.deepEqual(linkProblems('README.md', mutatedReadme(['(docs/configuration.md#models)', '(docs/configuration.md#modelz)'])),
    ['README.md links to docs/configuration.md#modelz, but docs/configuration.md has no such heading'])
  assert.deepEqual(linkProblems('README.md', mutatedReadme(['href="docs/troubleshooting.md"', 'href="docs/troubleshoot.md"'])),
    ['README.md links to docs/troubleshoot.md, which does not exist'])
  assert.deepEqual(linkProblems('README.md', mutatedReadme(['href="#install"', 'href="#instal"'])),
    ['README.md links to #instal, but README.md has no such heading'])
  assert.deepEqual(linkProblems('README.md', mutatedReadme([`src="${RAW_BASE}assets/banner-light.svg"`, `src="${RAW_BASE}assets/banner-light.png"`])),
    [`README.md links to ${RAW_BASE}assets/banner-light.png, which does not exist`])
  assert.deepEqual(linkProblems('README.md', mutatedReadme([`srcset="${RAW_BASE}assets/banner-dark.svg"`, `srcset="${RAW_BASE}assets/banner-dark.png"`])),
    [`README.md links to ${RAW_BASE}assets/banner-dark.png, which does not exist`])
  assert.deepEqual(linkProblems('docs/how-it-works.md', mutatedHowItWorks(['(decisions/)', '(decision/)'])),
    ['docs/how-it-works.md links to decision/, which does not exist'])
})

const docsPages = () => markdownFiles().filter(file => file.startsWith(`docs${sep}`))

/** Anthropic renamed Extra Usage to usage credits, so a reader who knows only the old name must meet it at the first mention on each page. */
const creditNameProblems = (file, text) => {
  const first = /usage[- ]credits/i.exec(text)
  if (first === null || /^usage credits \(formerly Extra Usage\)/i.test(text.slice(first.index))) return []
  return [`${file} first mentions usage credits as "${text.slice(first.index, first.index + 40)}", without "(formerly Extra Usage)" right after it`]
}

test('the first mention of usage credits on every docs page says "(formerly Extra Usage)"', () => {
  const pages = docsPages()
  assert.ok(pages.length >= 13, `only ${pages.length} docs pages found`)
  assert.ok(pages.filter(file => /usage[- ]credits/i.test(read(file))).length >= 7, 'fewer docs pages mention usage credits than before')
  for (const file of pages) assert.deepEqual(creditNameProblems(file, read(file)), [])
})

test('a docs page that first mentions usage credits without the old name is reported', () => {
  assert.deepEqual(creditNameProblems('docs/a.md', 'The usage-credits guard, and later usage credits (formerly Extra Usage).\n'),
    ['docs/a.md first mentions usage credits as "usage-credits guard, and later usage cre", without "(formerly Extra Usage)" right after it'])
  assert.deepEqual(creditNameProblems('docs/a.md', 'Paid by usage credits, not by usage credits (formerly Extra Usage).\n'),
    ['docs/a.md first mentions usage credits as "usage credits, not by usage credits (for", without "(formerly Extra Usage)" right after it'])
  assert.deepEqual(creditNameProblems('docs/a.md', 'Usage credits (formerly Extra Usage) first, usage credits later.\n'), [])
  assert.deepEqual(creditNameProblems('docs/a.md', 'No mention here.\n'), [])
})
