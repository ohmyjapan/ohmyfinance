// npx tsx scripts/manage-lookups.ts worker show | worker set <email or id>
// npx tsx scripts/manage-lookups.ts accounts show | accounts add|remove <email or id>
// MONGO_URI selects the database. Mutations are dry runs unless --apply is present.
import mongoose from 'mongoose'
import User from '../server/models/User'
import { IntakeLookupAccount as Accounts } from '../server/models/FinanceIntakeLookup'

async function main(args: string[]) {
  const apply = args.includes('--apply')
  const [group, verb, who, ...rest] = args.filter(a => a !== '--apply')
  const verbs: Record<string, string[]> = { worker: ['set', 'show'], accounts: ['add', 'remove', 'show'] }
  if (!verbs[group]?.includes(verb) || (verb === 'show' ? !!who : !who) || rest.length) {
    throw Error('Usage: worker show | worker set <email or id> | accounts show | accounts add|remove <email or id> [--apply]')
  }
  if (!process.env.MONGO_URI) throw Error('MONGO_URI is required')
  await mongoose.connect(process.env.MONGO_URI)
  try {
    if (verb === 'show') {
      const rows = await Accounts.find({ key: group === 'worker' ? 'worker' : /^account:/ }).sort({ key: 1 }).lean()
      const users = await User.find({ _id: { $in: rows.map(row => row.ownerId) } }).select('email').lean()
      const addresses = new Map(users.map(u => [String(u._id), u.email]))
      for (const row of rows) console.log(String(row.ownerId), addresses.get(String(row.ownerId)) ?? '(user missing)')
      console.log(rows.length + (group === 'worker' ? ' lookup worker account(s)' : ' listed account(s)'))
      return
    }
    const user = await User.findOne(/^[a-f\d]{24}$/i.test(who) ? { _id: who } : { email: who.trim().toLowerCase() }).select('email').lean()
    if (!user) throw Error('No user ' + who)
    const key = group === 'worker' ? 'worker' : 'account:' + user._id
    if (apply) {
      await Accounts.init()
      if (verb === 'remove') await Accounts.deleteOne({ key })
      else await Accounts.updateOne({ key }, { $set: { ownerId: user._id } }, { upsert: true })
    }
    console.log(apply ? 'APPLY' : 'DRY RUN', group, verb, String(user._id), user.email)
  } finally {
    await mongoose.disconnect()
  }
}
main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1 })
