import { feedTTL, type FeedTTL } from "./feedTTL"
import { createHash } from "node:crypto"
import { cacheCommand } from "./feedRedis"
import type { RequestTiming } from "./apiPerformance"

export type Layer = "photo" | "base" | "user" | "comments" | "likes"
export type Context = {
  groupID:string; namespace:string; enabled:Set<Layer>; ttl?:FeedTTL; perf:RequestTiming
}
export type Row = Record<string, unknown>
const hash = (s:string) => createHash("sha256").update(s).digest("base64url")
const encode = (v:unknown) => JSON.stringify(v, (_, x) => typeof x === "bigint" ? Number(x) : x)

// One timeout per pipeline, using only the existing GET and SET permissions.
async function pipeline(keys:string[],writes?:{ values:Map<string,string>; layer:Layer; ttl?:FeedTTL }) {
  const result:(string|null)[]=[]
  for(let i=0;i<keys.length;i+=128) {
    const batch=await cacheCommand(async c=>{
      const pipe=c.multi()
      for(const key of keys.slice(i,i+128)) {
        if(writes) pipe.set(key,writes.values.get(key)!,{EX:feedTTL(writes.layer, writes.ttl),NX:true})
        else pipe.get(key)
      }
      return pipe.execAsPipeline()
    },30)
    if(!batch) throw Error("redis bypass")
    for(const value of batch as unknown[]) {
      if(value!==null && typeof value!=="string") throw Error("unexpected reply")
      result.push(value)
    }
  }
  return result
}

// Only share simultaneous reads of exactly the same ordered, versioned keys.
// Never retain values between requests or share per-user response data.
const reads=new Map<string,Promise<(string|null)[]>>()
async function read(keys:string[]) {
  const signature=keys.join("|")
  const pending=reads.get(signature)
  if(pending) return pending
  const promise=pipeline(keys)
  reads.set(signature,promise)
  try { return await promise } finally { reads.delete(signature) }
}

export async function resources<T>(
  ctx:Context, layer:Layer, versions:Map<string,string>,
  fetchRows:(ids:string[])=>Promise<Map<string,T>>
):Promise<Map<string,T>> {
  const ids=[...versions.keys()]
  if(!ids.length) return new Map()
  if(!ctx.enabled.has(layer)) return fetchRows(ids)
  if(ids.length>800) throw Error("oversize")
  const keys=ids.map(id=>"tp:feed:"+ctx.namespace+":v2:"+layer+":"+
    hash(JSON.stringify([ctx.groupID,id,versions.get(id)])))
  const result=new Map<string,T>()
  const missing:string[]=[]
  const raw=await ctx.perf.concurrent(layer+"Read",read(keys))
  raw.forEach((value,i)=>{
    if(value==null) { missing.push(ids[i]); return }
    const sep=value.indexOf(".")
    const body=value.slice(sep+1)
    if(sep<0 || hash(keys[i]+body)!==value.slice(0,sep)) throw Error("invalid cache")
    result.set(ids[i],JSON.parse(body))
  })
  const fields=ctx.perf.fields.layers ??= {}
  fields[layer]=result.size+"/"+ids.length
  if(!missing.length) return result
  const loaded=await ctx.perf.concurrent(layer+"SQL",fetchRows(missing))
  const writes=new Map<string,string>()
  ids.forEach((id,i)=>{
    if(result.has(id)) return
    const row=loaded.get(id)
    if(row===undefined) throw Error("resource changed")
    result.set(id,row)
    const body=encode(row)
    if(Buffer.byteLength(body)<=32768) writes.set(keys[i],hash(keys[i]+body)+"."+body)
  })
  await ctx.perf.concurrent(layer+"Write",pipeline([...writes.keys()],{values:writes,layer,ttl:ctx.ttl}))
    .catch(()=>{ fields[layer]="writeBypass" })
  return result
}
