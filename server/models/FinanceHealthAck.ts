import mongoose, { Schema } from 'mongoose'

// A signed human reply may beat the HTTP receipt supplying its parent's Slack ts.
// Keep just the accepted command's identifiers and the roots active at its arrival.
const schema=new Schema({
  _id:String,owner:{type:Schema.Types.ObjectId,required:true},generation:String,
  thread:String,reply:String,actor:String,roots:[String],
})
schema.index({owner:1,generation:1,thread:1})
export const HealthAck=mongoose.models.HealthAck || mongoose.model('HealthAck',schema)
