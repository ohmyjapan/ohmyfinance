// Run through the hub: node scripts/zoomer-verify.mjs --run-fixture omf-intake-lookups.mjs --cwd <worktree>
// On a copy of the built app: numbered HTTP checks against an owned MongoDB, followed by
// compiled defects and the identity and auction reader defects in the pure unit suite. The real-worker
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
  { name: 'unused private source kept', check: 4, anchor: /\[row\.firstSource, \.\.\.all\.filter\(isPublic\)\]/g, replacement: 'all' },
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
  { name: 'unreadable page retried daily', check: 12, failure: 'failed lookup retried more than three times',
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
    anchor: "const kindPages = type === 'website' ? pages.filter(site) : pages;",
    replacement: "const kindPages = type === 'website' ? [...pages.filter(site), ...sources.filter(s => s.kind === 'context')] : pages;" },
  { name: 'scan starts at its mark', check: 9, failure: 'pass wrote no website row for late.example.invalid',
    anchor: 'new Date(+account.markAt - overlapMs)', replacement: 'account.markAt' },
  { name: 'list loads captured pages', check: 16, failure: 'list read captured pages',
    anchor: 'const websites = new Map(rows.filter((row) => row.type === "website").map((row) => [row.host, row]));',
    replacement: 'await IntakeLookupEvidence.find({ lookupId: { $in: rows.map(row => row._id) } }).lean();\n$&' },
  { name: 'unverified site name shown', check: 10, failure: 'unverified site name reached the order',
    anchor: 'supplier.shopName && pages.some(p => own(p) && p.text.includes(supplier.shopName))',
    replacement: 'supplier.shopName' },
  { name: 'kind taken from another host', check: 10, failure: 'kind from another',
    anchor: "const kindPages = type === 'website' ? pages.filter(site) : pages;", replacement: 'const kindPages = pages;' },
  { name: 'worker outage never retried', check: 12, failure: 'next JST day did not requeue',
    anchor: 'finishedAt: { $lt: startOfJstDay(now) }', replacement: 'finishedAt: { $lt: new Date(0) }' },
  { name: 'repeated outage retried despite a delivery', check: 12, failure: 'another delivered result stops repeated failure',
    anchor: 'retryStopped: { $ne: true },', replacement: 'retryStopped: { $in: [true, false, null] },' },
  { name: 'developer summary on customer order', check: 14, failure: 'customer received developer summary',
    anchor: 'return await ownedRecordParties(ownerId, record) ?? { website: null, sellers: [] };',
    replacement: `const row = await IntakeLookup.findOne({ ownerId, host: websiteHost(record.values.merchantUrl), type: "website" }).select("report.summary").lean();
      return { ...await ownedRecordParties(ownerId, record), summary: row?.report?.summary };` },
  { name: 'unmarked auction-list seller queued', check: 18, failure: 'unmarked auction sent to worker',
    anchor: 'const target = sellerTarget(order, address, websites.get(host));',
    replacement: `$&
      if (target.kind === "file-private") await queueIntakeLookup({ ownerId, type: "seller", host,
        identity: auctionSellerIdentity(order.values.merchant), merchant: order.values.merchant,
        merchantUrl: address, newestOrderAt: order.updatedAt });` },
  { name: 'seller shared across accounts', check: 19, failure: 'another account read the delivered seller',
    anchor: 'const sellersByKey = new Map(rows.filter((row) => row.type === "seller").map((row) => [row.key, row]));',
    replacement: `$&
      for (const seller of await IntakeLookup.find({ type: "seller", host: { $in: [...hosts] }, state: "ready" }).lean()) {
        sellersByKey.set(intakeLookupKey(ownerId, "seller", seller.host, seller.identity), seller);
      }` },
  { name: 'seller company from job text', check: 19, failure: 'context missing',
    anchor: 'quotedPages(supplier.citations, pages, supplier.legalName)', replacement: 'quotedPages(supplier.citations, sources, supplier.legalName)' },
  { name: 'same website number sentence omitted', check: 19, failure: 'own missing',
    anchor: "notes.push('サイト運営会社と同じ登録番号です');", replacement: 'void 0;' },
  { name: 'other website sentence omitted', check: 19, failure: 'external missing',
    anchor: "const notes = external.map(other => '販売ページとは別のサイト（' + other + '）の記載です');", replacement: 'const notes = [];' },
  { name: 'same website name sentence omitted', check: 19, failure: 'name missing',
    anchor: "notes.push('サイト運営会社と同じ会社名です');", replacement: 'void 0;' },
  { name: 'whole address of another site', check: 19, failure: 'another site exposed its full address',
    anchor: 'used.map(p => own(p) ? p.url : websiteHost(p.url))', replacement: 'used.map(p => p.url)' },
  { name: 'worker failure prose on order', check: 19, failure: 'unknown-failure missing',
    anchor: /return \{ status: failureText\(failure\), notes \}([\s\S]*?)fields\.shown = \{ state: "failed", failure \};/g,
    replacement: 'return { status: shown?.message || failureText(failure), notes }$1fields.shown = { state: "failed", failure, message: body.error };' },
  { name: 'auction queued before reading page', check: 22, failure: 'auction queued before reading its page',
    anchor: 'const id = auctionId(address);', replacement: `$&
      await queueIntakeLookup({ ownerId, type: "seller", host, identity: address, merchant: "", merchantUrl: address, newestOrderAt: order.updatedAt });` },
  { name: 'unreadable auction sent to worker', check: 22, failure: 'unread auction queued for lookup',
    anchor: 'const sellerId = "sellerId" in result ? result.sellerId : void 0;',
    replacement: 'const sellerId = "sellerId" in result ? result.sellerId : result.state === "unreadable" ? page.auctionId : void 0;' },
  { name: 'auction redirect followed', check: 22, failure: 'reader followed a redirect',
    anchor: /fetch\(origin \+ pathFor\(id\), \{\s*redirect: "manual"/g, replacement: 'fetch(origin + pathFor(id), { redirect: "follow"' },
  { name: 'wrong auction ID accepted', check: 22, failure: 'reader accepted missing flag or different auction ID',
    anchor: 'if (item.auctionId !== id) return unreadable', replacement: 'if (false) return unreadable' },
  { name: 'pass continues after refusal', check: 22, failure: 'continued the same pass after 403',
    anchor: 'if (result.status === 403 || result.status === 429) break;', replacement: 'if (result.status === 429) break;' },
  { name: 'refused page never reread', check: 22, failure: 'refused page never read on next JST day',
    anchor: '{ state: "unreadable", retryable: true, day: { $lt: day } }', replacement: '{ state: "unreadable", retryable: true, day: { $lt: "" } }' },
  { name: 'different registered name shown as matching', check: 24, failure: 'registered name comparison',
    anchor: 'normalizeMerchant(page.name) !== normalizeMerchant(shown.company)', replacement: 'false' },
  { name: 'purchase date omitted from tax line', check: 24, failure: 'purchase day inside registration',
    anchor: "const purchase = isDay(purchaseDate) ? purchaseDate : '';", replacement: "const purchase = '';" },
  { name: 'tax detail for another number accepted', check: 24, failure: 'wrong-url-number: unrelated capture',
    anchor: " || url.searchParams.get('selRegNo') !== number.slice(1)", replacement: '' },
  { name: 'tax detail accepted from another host', check: 24, failure: 'wrong-host: unrelated capture',
    anchor: ' || url.host !== taxHost', replacement: '' },
  { name: 'future end date already ended', check: 24, failure: 'future end date',
    anchor: 'end && at >= end[1]', replacement: 'end' },
  { name: 'expired or cancelled on purchase date ignored', check: 24, failure: 'purchase on or after end',
    anchor: 'end && at >= end[1]', replacement: 'false' },
  { name: 'absent number shown as registered', check: 24, failure: 'absent number',
    anchor: "if (page.state === 'absent') return '国税庁公表サイトにこの番号はありません", replacement: "if (false) return '国税庁公表サイトにこの番号はありません" },
  { name: 'unrecognised page shown as registered', check: 24, failure: 'unrecognised page',
    anchor: "if (page.state === 'unrecognised') return '国税庁公表サイトのページを読み取れませんでした'", replacement: "if (false) return ''" },
  { name: 'missing tax page never queued', check: 25, failure: 'missing page never queued',
    anchor: 'const fields = page ? { taxPage: page } : {', replacement: 'if (!page) continue; $&' },
  { name: 'page-only lookup queued again after no page', check: 25, failure: 'page-only job repeated after its result',
    anchor: 'if (refused) throw ',
    replacement: 'if (row.taxJobNumber && fields.taxPage?.state === "unread") await IntakeLookup.updateOne({ _id: row._id }, { $set: { state: "queued", attempts: 0, taxJobNumber: row.taxJobNumber } });\n$&' },
  { name: 'correction written across accounts', check: 26, failure: 'correction reached the other account',
    anchor: 'if (!result.matchedCount) throw correctionConflict();',
    replacement: `$&
      await IntakeLookup.updateMany({ ownerId: { $ne: ownerId }, host: websiteHost(record.values.merchantUrl),
        type: args.block, ...(website ? {} : { identity: target.identity }) }, { $set: fields });` },
  { name: 'lookup replaces customer correction', check: 26, failure: 'later lookup replaced seller correction',
    anchor: 'fields.taxScanPending = !!fields.shown.number;', replacement: '$&\nfields.correction = null;' },
  { name: 'same correction marker applied twice', check: 28, failure: 'action done twice for one marker',
    anchor: 'if (op.state !== "claimed") return respond(definition, op);',
    replacement: `if (op.state === "done" && definition.name === "correct_intake_party") {
        await FinanceActionOperation.db.collection("financeintakelookups").updateOne(
          { ownerId: scope.agent.ownerId, key: args.lookupKey },
          { $set: { "correction.company": args.company }, $push: { correctionOperations: { operationId, name: definition.name } }, $inc: { revision: 1 } });
      }
      $&` }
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

// The identity and page reader rules run under node --test against the pure module.
// Give the test its own modules beside the packaged app before introducing a defect.
async function unitDefects(app) {
  await mkdir(path.join(app, 'scripts'), { recursive: true })
  await mkdir(path.join(app, 'shared'), { recursive: true })
  for (const relative of [unitScript, ruleModule, 'shared/finance-intake-filetypes.mjs', 'shared/finance-intake.mjs', 'shared/finance-draft.mjs', 'shared/finance-research.mjs']) {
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
  for (const [check, name, anchor, replacement] of [
    [15, 'seller-id-case', "sellerId.replace(/[！-～]/g", "sellerId.toLowerCase().replace(/[！-～]/g"],
    [15, 'shop-item-address', 'identity: url.origin + url.pathname + url.search', 'identity: order.values.merchant'],
    [21, 'text-flag', 'seller?.isStore === true', "String(seller?.isStore) === 'true'"],
    [21, 'flag-elsewhere', 'const seller = item.seller', `const seller = html.includes('"isStore":true') ? { isStore: true, aucUserId: 'DemoShop' } : item.seller`]
  ]) {
    if (original.split(anchor).length !== 2) throw Error(name + ': unit anchor must occur once')
    try {
      await writeFile(file, original.replace(anchor, replacement))
      const result = await unit()
      if (result.code !== 1 || !result.text.includes(name)) throw Error(name + ': unit defect did not flip its assertion')
      notes.push('lookups:' + check + ' red on ' + name)
    } finally { await writeFile(file, original) }
  }
  return notes
}

export default {
  name: 'omf-intake-lookups',
  covers: [script, unitScript, ruleModule, 'scripts/manage-lookups.ts', 'server/api/finance-research/[...path].ts',
    'server/models/FinanceIntakeLookup.ts', 'server/services/financeIntakeLookupService.ts', 'server/services/financeIntakeSellerService.ts',
    'server/plugins/intakeSellerPass.ts', 'server/services/financeIntakeAuctionPageService.ts', 'server/models/FinanceIntake.ts', 'server/services/financeIntakeService.ts',
    'server/api/finance-intake/[...path].ts', 'server/api/developer/[...path].ts', 'server/services/financeIntakeActionService.ts',
    'server/services/financeAssistantService.ts', 'pages/intake/index.vue', 'pages/intake/[id].vue', 'pages/developer/index.vue',
    'shared/finance-navi-features.mjs', 'components/finance/AssistantConversation.vue',
    'docs/intake.md', 'docs/developer-entry.md', 'docs/navi-intake.md'],
  async run() {
    const app = await mkdtemp(path.join(root, '.zoomer-intake-lookups-'))
    const notes = []
    let pass = true
    let executed = false
    try {
      const output = path.join(app, '.output')
      await cp(path.join(root, '.output'), output, { recursive: true, dereference: true })
      notes.push(...await unitDefects(app))
      const control = await integration(app, false)
      const lines = control.text.split(/\r?\n/)
      notes.push('control: ' + lines.filter(l => /^(PASS|FAIL|SETUP)/.test(l)).join(' / '))
      for (let number = 1; number <= 28; number++) {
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
