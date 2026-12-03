// Run through the hub with --run-fixture omf-customer-list.mjs --cwd <OMF worktree>.
// Run the controls on an owned MongoDB, then restore each defect in a disposable
// copy and require its named assertion. No account or file from outside the test is used.
import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const service = 'server/services/financeCustomerListService.ts'
const integration = 'scripts/finance-customer-list-integration.cjs'
const unit = 'scripts/finance-customer-list.test.mjs'
const files = [service, integration, unit, 'shared/finance-customer-list.mjs', 'shared/finance-customer-list.d.mts',
  'server/models/FinanceCustomerList.ts', 'scripts/manage-customer-list.ts', 'shared/finance-intake-sellers.mjs',
  'shared/finance-intake-sellers.d.mts', 'server/services/financeIntakeSellerService.ts', 'server/services/financeIntakeActionService.ts',
  'pages/intake/index.vue', 'pages/intake/[id].vue', 'server/services/financeIntakeLookupService.ts',
  'server/models/FinanceIntakeLookup.ts', 'pages/developer/index.vue', 'server/api/finance-intake/[...path].ts']
export const timeoutMs = 300000

function run(cwd, args, checks = '', appRoot = root) {
  return new Promise(resolve => execFile(process.execPath, args, { cwd, windowsHide: true, timeout: 120000,
    env: { ...process.env, MONGO_URI: '', MONGODB_URI: '', NUXT_MONGO_URI: '', OMF_CUSTOMER_LIST_CHECKS: checks, OMF_CUSTOMER_LIST_APP_ROOT: appRoot }
  }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, text: stdout + stderr })))
}

export default {
  name: 'omf-customer-list',
  covers: files,
  async run() {
    const notes = []
    let executed = false
    const dir = await mkdtemp(path.join(tmpdir(), 'omf-customer-list-fixture-'))
    const modules = path.join(dir, 'node_modules')
    let linked = false
    try {
      const pure = await run(root, ['--test', '--test-reporter=tap', unit])
      if (pure.code !== 0 || !/# pass [1-9]/.test(pure.text) || !/# skipped 0/.test(pure.text)) throw Error('unit control: ' + pure.text)
      notes.push('unit control: ' + pure.text.match(/# pass \d+/)[0])
      const control = await run(root, [integration])
      notes.push(control.text.trim())
      if (control.code !== 0 || [2, 3, 4, 5, 9, 10, 11, 12, 13, 18, 19, 20, 22, 23, 24].some(id => !control.text.split(/\r?\n/).includes('PASS list:' + id))) {
        throw Error('integration control did not complete')
      }
      executed = true
      // Use the installed dependencies. Unlink the junction before removing the copy.
      await symlink(path.join(root, 'node_modules'), modules, process.platform === 'win32' ? 'junction' : 'dir')
      linked = true
      for (const file of [...files, 'shared/amex.mjs', 'shared/finance-draft.mjs', 'shared/finance-company-public-research.mjs',
        'shared/finance-intake.mjs', 'shared/finance-intake-filetypes.mjs', 'shared/finance-import-overlap.mjs',
        'shared/finance-payment-match.mjs', 'shared/finance-pending.mjs', 'shared/finance-research.mjs', 'server/models/FinanceIntake.ts', 'server/models/FinancePaymentMatch.ts',
        'server/models/Finance.ts', 'server/models/FinanceInventoryMatch.ts', 'server/models/FinanceMerchantLink.ts',
        'server/models/FinanceDraft.ts', 'server/models/FinanceReview.ts', 'server/models/User.ts']) {
        await mkdir(path.dirname(path.join(dir, file)), { recursive: true })
        await cp(path.join(root, file), path.join(dir, file))
      }
      const target = path.join(dir, service)
      const original = await readFile(target, 'utf8')
      const anchor = 'if (tooSmall && !smaller)'
      if (original.split(anchor).length !== 2) throw Error('short-load guard must occur once')
      await writeFile(target, original.replace(anchor, 'if (false)'))
      const mutant = await run(dir, [integration], '5')
      const failure = mutant.text.split(/\r?\n/).find(line => line.startsWith('FAIL list:5') && line.includes('list:5 short load accepted'))
      if (mutant.code !== 1 || !failure) throw Error('short load accepted: named assertion did not fail: ' + mutant.text)
      notes.push('short load accepted: ' + failure)
      await writeFile(target, original)

      const save = 'const entries = Array.from(fits,'
      if (original.split(save).length !== 2) throw Error('expected one fit write')
      await writeFile(target, original.replace(save, `for (const [id, fit] of fits) if (fit.state === 'one') {
        await PaymentMatch.updateOne({ ownerId, paymentKey: fit.paymentKey }, { $push: { allocations: { status: 'linked', target: { kind: 'intake', recordId: id } } } }, { upsert: true })
      }
      ` + save))
      const allocated = await run(dir, [integration], '10')
      const changed = allocated.text.split(/\r?\n/).find(line => line.includes('FAIL list:10') && line.includes('list:10 pass wrote an allocation'))
      if (allocated.code !== 1 || !changed) throw Error('allocation write missed its assertion: ' + allocated.text)
      notes.push('allocation written: ' + changed)
      await writeFile(target, original)

      const rulesFile = path.join(dir, 'shared/finance-customer-list.mjs')
      const rules = await readFile(rulesFile, 'utf8')
      for (const [anchor, replacement, failureText] of [
        ["['store', 'confirmed', 'delivery'].includes(line.source)", "['store', 'confirmed', 'delivery', 'fit'].includes(line.source)", 'list:15 fit stood as seller'],
        ["context.business === 'business'", "context.business !== 'unsettled'", 'list:15 private seller replaced'],
        ["if (folded[cut] === ' ') names.push", "if (true) names.push", 'list:7 prefix without a space']
      ]) {
        if (rules.split(anchor).length !== 2) throw Error('expected one standing rule: ' + anchor)
        await writeFile(rulesFile, rules.replace(anchor, replacement))
        const broken = await run(dir, ['--test', '--test-reporter=tap', unit])
        if (broken.code !== 1 || !broken.text.includes('ERR_ASSERTION') || !broken.text.includes(failureText)) {
          throw Error('standing defect did not trigger ' + failureText + ': ' + broken.text)
        }
        notes.push('defect detected: ' + failureText)
      }
      await writeFile(rulesFile, rules)

      const output = path.join(dir, '.output')
      await cp(path.join(root, '.output'), output, { recursive: true, dereference: true })
      const chunks = path.join(output, 'server/chunks')
      const compiled = (await readdir(chunks, { recursive: true })).filter(name => name.endsWith('.mjs'))
      for (const [check, label, anchor, replacement, assertion] of [
        ['18', 'list read without its account', 'find({ ownerId, loadId: load._id, $or: names })',
          'find({ loadId: load._id, $or: names })', 'read missing its account'],
        ['2', 'second sheet read', 'bookSheets: true }).SheetNames', 'bookSheets: false }).SheetNames',
          'list:2 second sheet guard ran after a worksheet read']
      ]) {
        let target, source
        for (const name of compiled) {
          const file = path.join(chunks, name), code = await readFile(file, 'utf8')
          if (!code.includes(anchor)) continue
          if (target || code.split(anchor).length !== 2) throw Error('duplicate compiled anchor: ' + anchor)
          target = file
          source = code
        }
        if (!target) throw Error('missing compiled anchor: ' + anchor)
        await writeFile(target, source.replace(anchor, replacement))
        const broken = await run(root, [integration], check, dir)
        const failure = broken.text.split(/\r?\n/).find(line => line.startsWith('FAIL list:' + check) && line.includes(assertion))
        if (broken.code !== 1 || !failure) throw Error(label + ' missed its assertion: ' + broken.text)
        notes.push(label + ': ' + failure)
        await writeFile(target, source)
      }
      return { pass: true, databaseCoverage: { executed, ownedProcess: executed }, message: notes.join('\n') }
    } catch (error) {
      notes.push(error.message)
      return { pass: false, databaseCoverage: { executed, ownedProcess: executed }, message: notes.join('\n') }
    } finally {
      if (linked) await unlink(modules)
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}
