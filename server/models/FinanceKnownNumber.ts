import mongoose, { Schema } from 'mongoose'

const oid = Schema.Types.ObjectId

// One store of known registration numbers for every account. It holds no account id.
// pool `confirmed` is a finished lookup, pool `list` a site row of a customer list.
// An entry is never deleted: `removed` (a later lookup found no number, or the list
// row is gone) and `shared` (a list site whose orders name several shops) keep it as
// a marker other accounts can see. lookupId, loadIds and sourceRow trace an entry for
// developers and never leave the server.
const known = new Schema({
  key: { type: String, required: true, unique: true },
  type: { type: String, enum: ['website', 'seller'], required: true },
  host: { type: String, required: true },
  identity: { type: String, default: '' },
  pool: { type: String, enum: ['confirmed', 'list'], required: true },
  company: String, number: String, kind: String,
  sources: { type: [String], default: [] }, day: String,
  removed: { type: Boolean, default: false }, shared: { type: Boolean, default: false },
  lookupId: oid, loadIds: { type: [oid], default: undefined }, sourceRow: Number
}, { timestamps: true })
known.index({ host: 1, type: 1 })
known.index({ updatedAt: 1 })

export const KnownNumber: mongoose.Model<any> = mongoose.models.FinanceKnownNumber ||
  mongoose.model('FinanceKnownNumber', known, 'financeknownnumbers')
