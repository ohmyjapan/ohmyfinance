import mongoose, { Schema } from 'mongoose'

const oid = Schema.Types.ObjectId
const mixed = Schema.Types.Mixed
const subscription = new Schema({
  owner: { type: oid, unique: true, required: true }, enabled: { type: Boolean, default: false },
  generation: String, since: Date, shareNames: Boolean, team: String, recipient: String, channel: String,
  channelName: String, pendingTeam: String, pendingInstallation: String,
  sealedSlackToken: { type:Schema.Types.Mixed, select:false },
  pendingHash: { type: String, select: false }, pendingUntil: Date, pendingUser: String, pendingChannel: String, pendingChannelName: String,
  lastSweep: Date, lastSent: Date, issue: String, lease: String, leaseUntil: Date,
}, { timestamps: true })
subscription.index({ pendingHash: 1 }, { unique: true, sparse: true })
const fact = new Schema({
  owner: oid, account: oid, job: String, at: Number, before: mixed, after: mixed,
})
fact.index({ owner: 1, account: 1, job: 1 }, { unique: true })
const notice = new Schema({
  _id: String, owner: { type: oid, required: true }, generation: String, account: String, kind: String,
  at: Number, event: String, root: String, lanes: mixed, status: String, ts: String, retryAt: Date,
  claimedAt: Date, claimId: String, deliveryBot: String, deliveryBotId: String, deliveryThread: String, emptySince: Date,
  ackAt: Date, ackActor: String, ackTs: String, error: String,
}, { timestamps: true })
notice.index({ owner: 1, generation: 1, account: 1, at: -1 })
notice.index({ owner: 1, generation: 1, status: 1, retryAt: 1 })
const tracking = new Schema({
  owner: oid, generation: String, account: String, kind: String, epoch: String, since: Number,
  root: String, lanes: mixed, checked: Number, carryBase: String, carryRoot: String,
})
tracking.index({owner:1,generation:1,account:1,kind:1},{unique:true})
export const HealthTracking = mongoose.models.HealthTracking || mongoose.model('HealthTracking', tracking)
export const HealthSubscription = mongoose.models.HealthSubscription || mongoose.model('HealthSubscription', subscription)
export const HealthCardFact = mongoose.models.HealthCardFact || mongoose.model('HealthCardFact', fact)
export const HealthNotice = mongoose.models.HealthNotice || mongoose.model('HealthNotice', notice)
