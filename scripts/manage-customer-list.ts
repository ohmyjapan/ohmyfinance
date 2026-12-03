// npx tsx scripts/manage-customer-list.ts load <account email or id> <file> [--smaller] [--apply]
// npx tsx scripts/manage-customer-list.ts show <account email or id>
// npx tsx scripts/manage-customer-list.ts pair show <account email or id>
// npx tsx scripts/manage-customer-list.ts pair set <account email or id> <payment label> <card account id> [--apply]
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import mongoose from 'mongoose'
import User from '../server/models/User'
import { CustomerListError } from '../shared/finance-customer-list.mjs'
import { CUSTOMER_LIST_MAX_BYTES, currentCustomerList, loadCustomerList, requireListAccount,
  setCustomerListPair, showCustomerListPairs } from '../server/services/financeCustomerListService'

async function main(args: string[]) {
  const pairing = args[0] === 'pair'
  const [verb, account, file, ...flags] = pairing ? args.slice(1) : args
  const valid = verb === 'show' ? !file : pairing ? verb === 'set' && file?.trim() && flags[0] &&
    (flags.length === 1 || (flags.length === 2 && flags[1] === '--apply')) :
    verb === 'load' && file && flags.every(flag => flag === '--smaller' || flag === '--apply')
  if (!account || !valid) {
    throw new CustomerListError('Usage: load <account> <file> [--smaller] [--apply] | show <account> | pair show <account> | pair set <account> <label> <card account id> [--apply]')
  }
  if (!process.env.MONGO_URI) throw new CustomerListError('MONGO_URI is required')
  await mongoose.connect(process.env.MONGO_URI)
  try {
    const user = await User.findOne(/^[a-f\d]{24}$/i.test(account) ? { _id: account } : { email: account.trim().toLowerCase() }).select('_id').lean()
    if (!user) throw new CustomerListError('Account not found', 404)
    const ownerId = String(user._id)
    if (pairing) {
      if (verb === 'show') console.log(JSON.stringify(await showCustomerListPairs(ownerId)))
      else {
        const apply = flags[1] === '--apply'
        await setCustomerListPair(ownerId, file, flags[0], apply)
        console.log(apply ? 'APPLY' : 'DRY RUN', file, flags[0])
      }
      return
    }
    if (verb === 'show') {
      await requireListAccount(ownerId)
      const load = await currentCustomerList(ownerId)
      console.log(load ? JSON.stringify({ finishedAt: load.finishedAt, counts: load.counts }) : 'No finished list')
      return
    }
    if ((await stat(file)).size > CUSTOMER_LIST_MAX_BYTES) throw new CustomerListError('Customer list exceeds 10 MB', 413)
    const apply = flags.includes('--apply')
    const result = await loadCustomerList({ ownerId, source: 'command', filename: path.basename(file),
      bytes: await readFile(file), smaller: flags.includes('--smaller'), apply })
    console.log(apply ? 'APPLY' : 'DRY RUN', JSON.stringify(result))
  } finally { await mongoose.disconnect() }
}

main(process.argv.slice(2)).catch(error => {
  console.error(error instanceof CustomerListError ? error.message : 'Customer list command failed')
  process.exitCode = 1
})
