import mongoose, { Schema } from 'mongoose'

const request = new Schema({
  _id: { type:String, required:true },
  owner: { type:Schema.Types.ObjectId, required:true },
  browser: { type:String, required:true, select:false },
  expiresAt: { type:Date, required:true },
  usedAt: Date,
  team: String, recipient: String, channel: String, channelName: String,
  sealedToken: { type:Schema.Types.Mixed, select:false },
}, { timestamps:true })
request.index({expiresAt:1},{expireAfterSeconds:0})

export const HealthSlackConnect = mongoose.models.HealthSlackConnect || mongoose.model('HealthSlackConnect',request)
