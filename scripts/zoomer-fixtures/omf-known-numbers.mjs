// Run through the hub: node scripts/zoomer-verify.mjs --run-fixture omf-known-numbers.mjs --cwd <worktree>
// On a copy of the built app: numbered HTTP checks against an owned MongoDB (the store of known
// numbers is emptied before every check), then compiled defects that must turn one check red.
// Check 1 drives the real read_page tool and the real worker class; its defect changes a copy of the worker module.
// Checks 17 to 19 are the spaced registration number: accepted at the server and by the real worker class,
// and everything that must stay refused. Check 20 runs the two pure unit suites that state the same rule.
// Check 16 (the worker tool marks a public PDF) is a unit test run by omf-intake.mjs.
// Checks 21 to 27 are the retry of a failed lookup: 12 hours after each failure, three times, never while the
// store answers it, one account at a time. Checks 28 to 31 are page reads that failed: the real worker class
// sets them aside and still delivers its answer, and everything else about a page list stays refused; their
// defects change a copy of the worker module or of the shared rule it imports. Checks 32 to 35 are the seller's
// own answer on a site without a kind, the number row of an account that shows a stored seller, and the two
// follow-ups of a change in the store. Check 36 is the failed seller lookup that is not retried once its site
// sells its own goods; its four defects are the four ways that hold can be too narrow or too wide. Check 37 is
// the seller lookup that finished with no company found: retried under the failed lookup's wait, count and holds,
// its line promising the try while one is left; its seven defects switch the new case off, widen it to every
// seller without a company, and take away the wait, the limit, each hold and the promise.
import { execFile } from 'node:child_process'
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const script = 'scripts/finance-known-numbers-integration.cjs'
const workerModule = 'research-worker/worker.mjs'
const sourceRules = 'shared/finance-research.mjs'
const unitScripts = ['scripts/finance-research.test.mjs', 'scripts/finance-intake-sellers.test.mjs']
// The unit tests of check 20 that must be present and green, by name.
const unitTests = [
  'a T-number shown with same-line spaces between its characters is literal evidence for the same digits',
  'a spaced T-number proof still needs the same digits on one line, and the answer itself stays unspaced',
  'a T-number needs a literal captured source, not a model assertion',
  'known numbers: a number quoted from the spaced tax-office line is kept on the order',
  'known numbers: a failed line promises another try only while one is left',
  'known numbers: a seller line without a company promises another try only while one is left',
  'known numbers: a seller the account found stays on the order while its site has no kind',
  'a failed page read is set aside before the strict source check, and nothing else is',
  'research job: the worker delivers its answer with the usable pages when a page read failed',
  'evaluation job: the worker delivers its answer with the usable pages when a page read failed',
  'intake job: the worker delivers its answer with the usable pages when a page read failed',
  'a page whose title tag cleans to nothing is saved under its host'
]
const checks = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 17, 18, 19, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37]
export const timeoutMs = 7200000
const defects = [
  { name: 'unmarked document accepted', check: 2, failure: 'plain document accepted',
    anchor: 's.kind === "document" && marked.has(s.id) && s.url.startsWith("https://")', replacement: 's.kind === "document"' },
  { name: 'second account searches a known site', check: 4, failure: 'second account searched a site that is already known',
    anchor: 'if (entry && !seen.has(host)) continue;', replacement: 'if (false) continue;' },
  { name: 'another account’s list named as the reader’s own', check: 5, failure: 'list named as own',
    anchor: 'own = accounts.includes(String(ownerId));', replacement: 'own = true;' },
  { name: 'list row with a bad check digit answers', check: 6, failure: 'list row (digit) answered',
    anchor: 'const number = usableListNumber(match.row);', replacement: 'const number = match.row.number;' },
  { name: 'mall list entry answers every shop', check: 7, failure: 'mall site with two shops was not searched',
    anchor: 'if (entry.pool === "list" && await namesSeveralShops(ownerId, host)) {', replacement: 'if (false) {' },
  { name: 'kind taken from another shop of the platform', check: 8, failure: 'kind quoted from the another shop host',
    anchor: "page[0] === 'www' && ", replacement: '' },
  { name: 'failed site fans out to its product pages', check: 9, failure: 'failed site searched once per product page',
    anchor: "if (kind !== '出店者が販売' && kind !== '出店者と個人') return { kind: 'waiting-site' }",
    replacement: "if (!kind && !website?.shown && !['failed', 'ready'].includes(website?.state)) return { kind: 'waiting-site' }" },
  { name: 'site retried every day', check: 27, failure: 'site without a kind retried more than once',
    anchor: 'siteRetried: { $ne: true },', replacement: 'siteRetried: { $in: [true, false, null] },' },
  { name: 'list outranks a found lookup', check: 10, failure: 'found lookup outranks the list',
    anchor: 'for (const pool of ["confirmed", "list"]) {', replacement: 'for (const pool of ["list", "confirmed"]) {' },
  { name: 'failed re-read drops the saved number', check: 11, failure: 'saved number dropped when a re-read failed',
    anchor: 'if (row.taxJobNumber || fields.state !== "ready") return;', replacement: 'if (row.taxJobNumber) return;' },
  { name: 'answered row stays in the queue', check: 12, failure: 'queued row whose answer is stored stayed in the queue',
    anchor: 'await IntakeLookup.deleteOne({ _id: row._id, state: "queued", revision: row.revision });', replacement: 'void 0;' },
  { name: 'store answer returned with its trace ids', check: 14, failure: 'load id reached the second account',
    anchor: /sources: entry\.sources \|\| \[\],(\s+)day: entry\.day \|\| "",/g,
    replacement: 'sources: [...entry.sources || [], ...(entry.loadIds || []).map(String)],$1day: entry.day || "",' },
  { name: 'number of a spaced proof dropped from the order', check: 17, failure: 'number missing from the spaced proof',
    anchor: 'quotedPages(supplier.citations, pages, supplier.invoiceNumber, quoteShowsNumber)',
    replacement: 'quotedPages(supplier.citations, pages, supplier.invoiceNumber)' },
  { name: 'spaced longer number accepted as its first thirteen digits', check: 19, failure: '14th digit accepted by the server',
    anchor: "(?!'+numberSpace+'*[0-9])", replacement: '' },
  { name: 'digits on two lines joined into one number', check: 19, failure: 'line break between digits accepted by the server',
    anchor: "const numberSpace='[ \\\\t", replacement: "const numberSpace='[ \\\\n\\\\t" },
  { name: 'failed lookup retried without the 12-hour wait', check: 21, failure: 'was retried after 11 hours',
    anchor: 'finishedAt: { $lte: waited }', replacement: 'finishedAt: { $lte: now }' },
  { name: 'failed lookup retried without a limit', check: 22, failure: 'failed lookup retried more than three times',
    anchor: 'retries: { $not: { $gte: lookupRetryLimit } },', replacement: '' },
  { name: 'failed lookup retried although the store answers it', check: 24, failure: 'was retried although the store answers it',
    anchor: 'if (answered.has(String(row._id))) continue;', replacement: 'if (false) continue;' },
  { name: 'every account retries a failed site at once', check: 25, failure: 'two accounts retried one site together',
    anchor: 'if (busy.has(item)) continue;', replacement: 'if (false) continue;' },
  { name: 'outage retry counted against the three tries', check: 26, failure: 'an outage retry was counted',
    anchor: 'counted ? { revision: 1, retries: 1 } : { revision: 1 }', replacement: '{ revision: 1, retries: 1 }' },
  { name: 'seller’s own answer hidden while its site has no kind', check: 32, failure: 'the seller’s own answer left the order',
    anchor: "!seller?.known && (seller?.shown?.company || seller?.shown?.state === 'private')", replacement: 'false' },
  { name: 'stored seller read only for a seller without a row', check: 33, failure: 'got no number row',
    anchor: '!ownAnswer(seen.get(key))', replacement: '!seen.has(key)' },
  { name: 'removed store entry followed by no search', check: 34, failure: 'got no search after its stored answer was removed',
    anchor: 'if (known.has(host) || own.has(host)) continue;', replacement: 'continue;' },
  { name: 'waiting retry withdrawn when the store gains its answer', check: 35, failure: 'a retry waiting in the queue was withdrawn',
    anchor: /repeat: false,(\s+)correction: null,/g, replacement: 'correction: null,' },
  { name: 'failed seller retried on a site that sells its own goods', check: 36, failure: 'a failed seller lookup was retried on a site that sells its own goods',
    anchor: 'sellerTarget({}, row.identity || "", shop).kind === "own"', replacement: 'false' },
  { name: 'stored site entry not applied to a failed seller', check: 36, failure: 'a failed seller lookup was retried on a site the store knows to sell its own goods',
    anchor: 'withKnown(own.get(row.host), known.get(knownItemKey("website", row.host)))', replacement: 'own.get(row.host)' },
  { name: 'seller the customer asked for held with its site', check: 36, failure: 'a seller the customer asked for was not retried',
    anchor: 'row.type === "seller" && !row.correction', replacement: 'row.type === "seller"' },
  { name: 'seller on an address with a fixed ruling held by its site’s kind', check: 36, failure: 'a seller on an address with a fixed ruling was not retried',
    anchor: 'sellerTarget({}, row.identity || "", shop).kind === "own"', replacement: '(shop?.correction?.kind || shop?.kind) === "自社販売"' },
  { name: 'seller without a company never retried', check: 37, failure: 'a seller lookup that found no company was not retried after 13 hours',
    anchor: '"shown.state": "no-company"', replacement: '"shown.state": "never"' },
  { name: 'every seller the lookup did not find retried', check: 37, failure: 'a seller the lookup could not identify was retried',
    anchor: '"shown.state": "no-company"', replacement: '"shown.state": { $ne: "found" }' },
  { name: 'seller without a company retried without the 12-hour wait', check: 37, failure: 'a seller lookup that found no company was retried after 11 hours',
    anchor: 'finishedAt: { $lte: waited }', replacement: 'finishedAt: { $lte: now }' },
  { name: 'seller without a company retried without a limit', check: 37, failure: 'a seller lookup that found no company was retried more than three times',
    anchor: 'retries: { $not: { $gte: lookupRetryLimit } },', replacement: '' },
  { name: 'seller without a company retried although the store answers it', check: 37, failure: 'a seller lookup that found no company was retried although the store answers it',
    anchor: 'if (answered.has(String(row._id))) continue;', replacement: 'if (false) continue;' },
  { name: 'every account retries a store without a company at once', check: 37, failure: 'two accounts retried one store together',
    anchor: '{ ...noCompanySeller, finishedAt: { $gt: waited } }', replacement: '{ _id: null }' },
  { name: 'retry promised on a seller line without a company whatever the count', check: 37, failure: 'no retry promised on a seller line without a company',
    anchor: "role !== 'website' && (row.retries || 0) < lookupRetryLimit", replacement: "role !== 'website' && false" }
]
// The worker and the shared rule it imports are not part of the built app. Each of these defects runs a
// changed copy: of the worker module, or of `module` together with a worker copy that imports it.
const workerDefects = [
  { name: 'public PDF mark dropped by the worker', check: 1, failure: 'citing the public PDF was refused',
    anchor: 'publicPages.has(s.id)', replacement: 'false' },
  { name: 'worker checks the page list before setting failed reads aside', check: 28, failure: 'the worker dropped its answer over failed page reads',
    anchor: 'validateSources(kept.sources)', replacement: 'validateSources(evidence.sources)' },
  { name: 'worker posts the kept pages without the strict check', check: 31, failure: 'posted by the worker as a result',
    anchor: 'sources=validateSources(kept.sources)', replacement: 'sources=kept.sources' },
  { name: 'browser error page not set aside', module: sourceRules, check: 30, failure: 'did not get exactly one correction call',
    anchor: "reason='not_https'", replacement: "reason=''" },
  { name: 'first source may be set aside', module: sourceRules, check: 31, failure: 'posted by the worker as a result',
    anchor: 'i>0&&', replacement: '' }
]

async function builtModules(directory) {
  const files = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...await builtModules(file))
    else if (entry.name.endsWith('.mjs')) files.push(file)
  }
  return files
}

const execute = (args, env, timeout) => new Promise(resolve => execFile(process.execPath, args, {
  cwd: root, env, windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024
}, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, text: stdout + stderr })))

function integration(app, check, workerFile) {
  const env = { ...process.env, MONGO_URI: '', MONGODB_URI: '', NUXT_MONGO_URI: '', OMF_KNOWN_APP_ROOT: app }
  delete env.OMF_KNOWN_CHECK
  delete env.OMF_KNOWN_WORKER_FILE
  if (check) env.OMF_KNOWN_CHECK = String(check)
  if (workerFile) env.OMF_KNOWN_WORKER_FILE = workerFile
  return execute([script], env, 1200000)
}

// Check 20. The pure rules, against the modules of this tree: no app, no database.
async function unitCheck() {
  const run = await execute(['--test', '--test-reporter=tap', ...unitScripts], { ...process.env }, 300000)
  const top = run.text.split(/\r?\n/)
  const red = top.filter(l => l.startsWith('not ok ')).map(l => l.replace(/^not ok \d+ - /, ''))
  const absent = unitTests.filter(name => !top.some(l => /^ok \d+ - /.test(l) && l.replace(/^ok \d+ - /, '') === name))
  const counted = /# pass [1-9]/.test(run.text) && /# fail 0\b/.test(run.text) && /# skipped 0\b/.test(run.text)
  const pass = run.code === 0 && counted && !red.length && !absent.length
  const summary = ['pass', 'fail', 'skipped'].map(word => run.text.match(new RegExp('# ' + word + ' \\d+'))?.[0] || '# ' + word + ' ?').join(' ')
  return { pass, note: (pass ? 'PASS' : 'FAIL') + ' known:20 unit ' + summary + (red.length ? ' / red: ' + red.join(' | ') : '') +
    (absent.length && !red.length ? ' / not green: ' + absent.join(' | ') : '') }
}

function flipped(run, defect) {
  const failure = run.text.split(/\r?\n/).find(l => l.startsWith('FAIL known:' + defect.check + ' '))
  const red = run.code === 1 && !!failure && (!defect.failure || failure.includes(defect.failure))
  return defect.name + ': ' + (red ? failure : 'NOT DETECTED, exit ' + run.code + (failure ? ' (' + failure + ')' : ''))
}

const occurrences = (text, anchor) => typeof anchor === 'string' ? text.split(anchor).length - 1 : (text.match(anchor) || []).length

// A copy of a module outside its folder: it imports its real neighbours by their file addresses,
// except the ones `redirect` points at another copy.
const standalone = (text, source, redirect = {}) => text
  .replace(/from\s+'(\.{1,2}\/[^']+)'/g, (_, specifier) => {
    const address = new URL(specifier, source).href
    return 'from ' + JSON.stringify(redirect[address] || address)
  })
  .replaceAll('import.meta.url', JSON.stringify(source.href))

async function workerDefect(app, defect, index) {
  const worker = pathToFileURL(path.join(root, workerModule))
  const source = pathToFileURL(path.join(root, defect.module || workerModule))
  const original = await readFile(source, 'utf8')
  const hits = occurrences(original, defect.anchor)
  if (hits !== 1) return { note: defect.name + ': anchor matches ' + hits, red: false }
  let file = path.join(app, 'defect-' + index + '-' + path.basename(defect.module || workerModule))
  await writeFile(file, standalone(original.replace(defect.anchor, defect.replacement), source))
  if (defect.module) {
    const changed = pathToFileURL(file).href
    file = path.join(app, 'defect-' + index + '-worker.mjs')
    const text = await readFile(worker, 'utf8')
    if (occurrences(text, "from '../" + defect.module + "'") !== 1) return { note: defect.name + ': the worker does not import ' + defect.module, red: false }
    await writeFile(file, standalone(text, worker, { [source.href]: changed }))
  }
  const note = flipped(await integration(app, defect.check, file), defect)
  return { note, red: !note.includes('NOT DETECTED') }
}

export default {
  name: 'omf-known-numbers',
  covers: [script, ...unitScripts, workerModule, 'research-worker/tools.mjs', 'server/models/FinanceKnownNumber.ts', 'server/services/financeKnownNumberService.ts',
    'server/services/financeIntakeLookupService.ts', 'server/services/financeIntakeSellerService.ts', 'server/services/financeCustomerListService.ts',
    'server/models/FinanceIntakeLookup.ts', 'shared/finance-intake-sellers.mjs', 'shared/finance-intake-sellers.d.mts',
    'shared/finance-customer-list.mjs', 'shared/finance-research.mjs', 'shared/finance-research.d.mts', 'docs/intake.md'],
  async run() {
    const app = await mkdtemp(path.join(root, '.zoomer-known-numbers-'))
    const notes = []
    let pass = true
    let executed = false
    try {
      const output = path.join(app, '.output')
      await cp(path.join(root, '.output'), output, { recursive: true, dereference: true })
      const unit = await unitCheck()
      const control = await integration(app, false)
      const lines = control.text.split(/\r?\n/)
      notes.push('control: ' + [...lines.filter(l => /^(PASS|FAIL|SETUP)/.test(l)), unit.note].join(' / '))
      executed = lines.some(l => /^(PASS|FAIL) known:/.test(l))
      const missing = checks.filter(number => !lines.includes('PASS known:' + number)).concat(unit.pass ? [] : [20])
      if (missing.length) throw Error('control missing green ' + missing.map(number => 'known:' + number).join(', '))
      pass = control.code === 0
      for (const [index, defect] of workerDefects.entries()) {
        const worker = await workerDefect(app, defect, index)
        notes.push(worker.note)
        if (!worker.red) pass = false
      }
      const files = await builtModules(path.join(output, 'server/chunks'))
      for (const defect of defects) {
        let original, target, hits = 0
        for (const file of files) {
          const text = await readFile(file, 'utf8')
          const count = occurrences(text, defect.anchor)
          if (count) { hits += count; original = text; target = file }
        }
        if (hits !== 1) { notes.push(defect.name + ': anchor matches ' + hits); pass = false; continue }
        try {
          await writeFile(target, original.replace(defect.anchor, defect.replacement))
          const note = flipped(await integration(app, defect.check), defect)
          if (note.includes('NOT DETECTED')) pass = false
          notes.push(note)
        } finally {
          await writeFile(target, original)
        }
      }
    } catch (error) {
      pass = false
      notes.push(error.message)
    } finally {
      await rm(app, { recursive: true, force: true, maxRetries: 5 })
    }
    return { pass, databaseCoverage: { executed, ownedProcess: executed }, message: notes.join(' · ') }
  }
}
