// Run through the hub: node scripts/zoomer-verify.mjs --run-fixture omf-intake-lookups.mjs --cwd <worktree>
// On a copy of the built app: numbered HTTP checks against an owned MongoDB, followed by
// compiled defects and the two identity defects in the pure unit suite. The real-worker
// leg runs once in the control. A missing CLI login still allows the mutation checks.
import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const script = 'scripts/finance-intake-lookups-integration.cjs'
const unitScript = 'scripts/finance-intake-sellers.test.mjs'
const ruleModule = 'shared/finance-intake-sellers.mjs'
export const timeoutMs = 3600000
const defects = [
  { name: 'any worker claims', check: 1, anchor: /!operator \|\| agent\.researchEnabled !== true/g, replacement: 'agent.researchEnabled !== true' },
  { name: 'oldest order first', check: 1, anchor: /sort: \{ repeat: 1, type: -1, newestOrderAt: -1,/g, replacement: 'sort: { repeat: 1, type: -1, newestOrderAt: 1,' },
  { name: 'unused private source kept', check: 4, anchor: /\[row\.firstSource, \.\.\.all\.filter\(\(s\) => s\.kind === "web"\)\]/g, replacement: 'all' },
  { name: 'unread page accepted as no company', check: 4, anchor: /!report\.supplier && !ownPage \? "page_unreadable" : ""/g, replacement: '""' },
  { name: 'worker ends a refused result', check: 4, anchor: /refused = true;/g, replacement: 'throw createError({ statusCode: 400, statusMessage: "Lookup evidence refused" });' },
  { name: 'unlisted account scanned', check: 8, failure: 'unlisted account acquired a lookup',
    anchor: 'const accounts = await IntakeLookupAccount.find({ key: /^account:/ }).select("ownerId markAt cursorId").lean();',
    replacement: '$&\nfor (const ownerId of await IntakeRecord.distinct("ownerId", { ownerId: { $nin: accounts.map(a => a.ownerId) } })) accounts.push({ _id: null, ownerId });' },
  { name: 'website shared across accounts', check: 8, failure: 'second account reads its own waiting website',
    anchor: 'const rows = keys.length ? await IntakeLookup.find({ ownerId, key: { $in: keys } })',
    replacement: 'const rows = keys.length ? await IntakeLookup.find({ type: "website", host: { $in: [...hosts] } }).sort({ newestOrderAt: -1, _id: -1 })' },
  { name: 'mark advances past an unwritten order', check: 9, failure: 'mark passed an unwritten order',
    anchor: 'firstFailure = Math.min(firstFailure, first);', replacement: 'firstFailure = orders.length;' },
  { name: 'unreadable page retried daily', check: 12, failure: 'page and refusal do not retry',
    anchor: 'failure: { $in: workerFailures },', replacement: 'failure: { $in: [...workerFailures, "page_unreadable"] },' },
  { name: 'private address queued', check: 11, failure: 'private address queued for lookup',
    anchor: 'let firstFailure = orders.length;',
    replacement: `$&
      for (const order of orders) {
        for (const address of orderAddresses(order)) {
          if (sellerTarget(order, address).kind === "private") {
            await queueIntakeLookup({ ownerId, type: "seller", host: websiteHost(address), identity: address,
              merchant: order.values.merchant, merchantUrl: address, newestOrderAt: order.updatedAt });
          }
        }
      }` },
  { name: 'unknown website kind accepted', check: 10, failure: 'kind from wrong-kind',
    anchor: 'allowed.includes(finding?.value) && quotedPages(finding.citations, kindPages)',
    replacement: 'finding && quotedPages(finding.citations, kindPages)' },
  { name: 'kind taken from job text', check: 10, failure: 'kind from context',
    anchor: "const kindPages = type === 'website' ? pages.filter(own) : pages;",
    replacement: "const kindPages = type === 'website' ? [...pages.filter(own), ...sources.filter(s => s.kind === 'context')] : pages;" },
  { name: 'scan starts at its mark', check: 9, failure: 'pass wrote no website row for late.example.invalid',
    anchor: 'new Date(+account.markAt - overlapMs)', replacement: 'account.markAt' },
  { name: 'list loads captured pages', check: 16, failure: 'list read captured pages',
    anchor: 'const websites = new Map(rows.map((row) => [row.host, row]));',
    replacement: 'await IntakeLookupEvidence.find({ lookupId: { $in: rows.map(row => row._id) } }).lean();\n$&' },
  { name: 'unverified site name shown', check: 10, failure: 'unverified site name reached the order',
    anchor: 'supplier.shopName && pages.some(p => own(p) && p.text.includes(supplier.shopName))',
    replacement: 'supplier.shopName' },
  { name: 'kind taken from another host', check: 10, failure: 'kind from another',
    anchor: "const kindPages = type === 'website' ? pages.filter(own) : pages;", replacement: 'const kindPages = pages;' },
  { name: 'worker outage never retried', check: 12, failure: 'next JST day did not requeue',
    anchor: 'finishedAt: { $lt: startOfJstDay(now) }', replacement: 'finishedAt: { $lt: new Date(0) }' },
  { name: 'repeated outage retried despite a delivery', check: 12, failure: 'another delivered result stops repeated failure',
    anchor: 'retryStopped: { $ne: true },', replacement: 'retryStopped: { $in: [true, false, null] },' },
  { name: 'developer summary on customer order', check: 14, failure: 'customer received developer summary',
    anchor: 'return await ownedRecordParties(ownerId, record) ?? { website: null, sellers: [] };',
    replacement: `const row = await IntakeLookup.findOne({ ownerId, host: websiteHost(record.values.merchantUrl), type: "website" }).select("report.summary").lean();
      return { ...await ownedRecordParties(ownerId, record), summary: row?.report?.summary };` }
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

async function integration(app, check) {
  const env = { ...process.env, MONGO_URI: '', MONGODB_URI: '', NUXT_MONGO_URI: '', OMF_LOOKUPS_APP_ROOT: app }
  if (check) {
    env.OMF_LOOKUPS_MUTANT = '1'
    env.OMF_LOOKUPS_CHECK = String(check)
  } else {
    delete env.OMF_LOOKUPS_MUTANT
    delete env.OMF_LOOKUPS_CHECK
  }
  return new Promise(resolve => execFile(process.execPath, [script], {
    cwd: root, env, windowsHide: true, timeout: 1200000, maxBuffer: 8 * 1024 * 1024
  }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, text: stdout + stderr })))
}

// These two rules run under node --test against the pure module, as on the app.
// Give the test its own modules beside the packaged app before introducing a defect.
async function identityDefects(app) {
  await mkdir(path.join(app, 'scripts'), { recursive: true })
  await mkdir(path.join(app, 'shared'), { recursive: true })
  for (const relative of [unitScript, ruleModule, 'shared/finance-intake-filetypes.mjs', 'shared/finance-intake.mjs', 'shared/finance-draft.mjs']) {
    await cp(path.join(root, relative), path.join(app, relative))
  }
  const unit = () => new Promise(resolve => execFile(process.execPath, ['--test', '--test-reporter=tap', unitScript], {
    cwd: app, windowsHide: true, timeout: 60000
  }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, text: stdout + stderr })))
  const control = await unit()
  if (control.code !== 0 || !/# pass [1-9]/.test(control.text) || !/# skipped 0/.test(control.text)) throw Error('seller unit control failed: ' + control.text.slice(-1600))
  const notes = ['seller unit control: ' + control.text.match(/# pass \d+/)[0]]
  const file = path.join(app, ruleModule)
  const original = await readFile(file, 'utf8')
  for (const [name, anchor, replacement] of [
    ['seller-id-case', "'seller-id:' + id", "'seller-id:' + id.toLowerCase()"],
    ['shop-item-address', 'identity: url.origin + url.pathname + url.search', 'identity: order.values.merchant']
  ]) {
    if (original.split(anchor).length !== 2) throw Error(name + ': unit anchor must occur once')
    try {
      await writeFile(file, original.replace(anchor, replacement))
      const result = await unit()
      if (result.code !== 1 || !result.text.includes(name)) throw Error(name + ': unit defect did not flip its assertion')
      notes.push('lookups:15 red on ' + name)
    } finally { await writeFile(file, original) }
  }
  return notes
}

export default {
  name: 'omf-intake-lookups',
  covers: [script, unitScript, ruleModule, 'scripts/manage-lookups.ts', 'server/api/finance-research/[...path].ts',
    'server/models/FinanceIntakeLookup.ts', 'server/services/financeIntakeLookupService.ts', 'server/services/financeIntakeSellerService.ts',
    'server/plugins/intakeSellerPass.ts', 'server/models/FinanceIntake.ts', 'server/services/financeIntakeService.ts',
    'server/api/finance-intake/[...path].ts', 'server/api/developer/[...path].ts', 'server/services/financeIntakeActionService.ts',
    'server/services/financeAssistantService.ts', 'pages/intake/index.vue', 'pages/intake/[id].vue', 'pages/developer/index.vue',
    'docs/intake.md', 'docs/developer-entry.md'],
  async run() {
    const app = await mkdtemp(path.join(root, '.zoomer-intake-lookups-'))
    const notes = []
    let pass = true
    let executed = false
    try {
      const output = path.join(app, '.output')
      await cp(path.join(root, '.output'), output, { recursive: true, dereference: true })
      notes.push(...await identityDefects(app))
      const control = await integration(app, false)
      const lines = control.text.split(/\r?\n/)
      notes.push('control: ' + lines.filter(l => /^(PASS|FAIL|SETUP)/.test(l)).join(' / '))
      for (let number = 1; number <= 17; number++) {
        if (!lines.includes('PASS lookups:' + number)) throw Error('control missing green lookups:' + number)
      }
      executed = true
      pass = control.code === 0 && lines.includes('PASS lookups:real-worker')
      const files = await builtModules(path.join(output, 'server/chunks'))
      for (const defect of defects) {
        let original, target, hits = 0
        for (const file of files) {
          const text = await readFile(file, 'utf8')
          const count = typeof defect.anchor === 'string' ? text.split(defect.anchor).length - 1 : (text.match(defect.anchor) || []).length
          if (count) { hits += count; original = text; target = file }
        }
        if (hits !== 1) { notes.push(defect.name + ': anchor matches ' + hits); pass = false; continue }
        try {
          await writeFile(target, original.replace(defect.anchor, defect.replacement))
          const run = await integration(app, defect.check)
          const failure = run.text.split(/\r?\n/).find(l => l.startsWith('FAIL lookups:' + defect.check + ' '))
          const flipped = run.code === 1 && !!failure && (!defect.failure || failure.includes(defect.failure))
          if (!flipped) pass = false
          notes.push(defect.name + ': ' + (flipped ? failure : 'NOT DETECTED, exit ' + run.code + (failure ? ' (' + failure + ')' : '')))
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
