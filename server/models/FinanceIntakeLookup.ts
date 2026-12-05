import mongoose, { Schema } from 'mongoose'

const oid = Schema.Types.ObjectId
const mixed = Schema.Types.Mixed

// The singleton key "worker" and one "account:<user id>" membership per listed user.
const membership = new Schema({
  key: { type: String, required: true, unique: true },
  ownerId: { type: oid, required: true },
  markAt: Date, cursorId: oid, sellerScanVersion: Number,
  // The customer lists the account last scanned against, and the newest stored number it has followed.
  knownListStamp: String, knownSeenAt: Date
}, { timestamps: true })

const lookup = new Schema({
  key: { type: String, required: true, unique: true },
  ownerId: { type: oid, required: true },
  type: { type: String, enum: ['website', 'seller', 'number'], required: true },
  host: { type: String, required: true },
  identity: String,
  newestOrderAt: { type: Date, required: true },
  merchantUrl: String, merchant: String,
  state: { type: String, enum: ['queued', 'working', 'ready', 'failed'], default: 'queued' },
  repeat: { type: Boolean, default: false },
  revision: { type: Number, default: 0 },
  attempts: { type: Number, default: 0 },
  agentId: oid, lease: String, leaseUntil: Date,
  instruction: String, context: mixed, firstSource: mixed,
  events: { type: [mixed], default: [] },
  failure: { type: String, default: '' },
  report: mixed, finishedAt: Date, queuedAt: Date, evidenceSlot: Number, evidenceRevision: Number,
  workerFailedAt: Date, lastDeliveredAt: Date, retryStopped: Boolean, siteRetried: Boolean, retries: Number,
  // A new run can be working while orders still display the last published result.
  shown: mixed, kind: String, sellersScannedAt: Date,
  correction: mixed, correctionOperations: { type: [mixed], default: undefined }, sortChangedAt: Date, lookupTaxPage: mixed,
  taxPage: mixed, taxRequested: String, taxJobNumber: String, taxScanPending: Boolean, taxResumeLookup: Boolean
}, { timestamps: true, minimize: false })
lookup.index({ ownerId: 1, state: 1, repeat: 1, type: -1, newestOrderAt: -1 })
lookup.index({ lastDeliveredAt: -1 }, { sparse: true })

// Two alternating slots keep page text out of order-list reads. A revision identifies
// the claim that supplied a slot, even if two workers finish around a lease expiry.
const evidence = new Schema({
  lookupId: { type: oid, required: true }, slot: { type: Number, required: true },
  revision: { type: Number, required: true }, digest: { type: String, required: true },
  sources: { type: [mixed], required: true }
}, { minimize: false })
evidence.index({ lookupId: 1, slot: 1 }, { unique: true })

export const IntakeLookup: mongoose.Model<any> = mongoose.models.FinanceIntakeLookup ||
  mongoose.model('FinanceIntakeLookup', lookup, 'financeintakelookups')
export const IntakeLookupAccount: mongoose.Model<any> = mongoose.models.FinanceIntakeLookupAccount ||
  mongoose.model('FinanceIntakeLookupAccount', membership, 'financeintakelookupaccounts')
export const IntakeLookupEvidence: mongoose.Model<any> = mongoose.models.FinanceIntakeLookupEvidence ||
  mongoose.model('FinanceIntakeLookupEvidence', evidence, 'financeintakelookupevidence')
const auctionPage = new Schema({
  key: { type: String, required: true, unique: true }, ownerId: { type: oid, required: true },
  auctionId: { type: String, required: true }, newestOrderAt: { type: Date, required: true }, orderCreatedAt: Date,
  state: { type: String, enum: ['pending', 'store', 'private', 'unreadable'], default: 'pending' },
  day: String, status: Number, reason: String, retryable: Boolean, sellerKey: String, sellerId: String
}, { timestamps: true })
auctionPage.index({ ownerId: 1, state: 1, newestOrderAt: -1 })
export const IntakeAuctionPage: mongoose.Model<any> = mongoose.models.FinanceIntakeAuctionPage ||
  mongoose.model('FinanceIntakeAuctionPage', auctionPage, 'financeintakeauctionpages')
const request = new Schema({ actorId: { type: oid, required: true }, ownerId: oid,
  method: { type: String, required: true }, path: { type: String, required: true }, reason: String,
  at: { type: Date, required: true } })
export const IntakeLookupRequest: mongoose.Model<any> = mongoose.models.FinanceIntakeLookupRequest ||
  mongoose.model('FinanceIntakeLookupRequest', request, 'financeintakelookuprequests')

export async function initializeIntakeLookups() {
  await Promise.all([IntakeLookup.init(), IntakeLookupAccount.init(), IntakeLookupEvidence.init(), IntakeLookupRequest.init(), IntakeAuctionPage.init()])
}
