// Generate a portable OpenAPI document from the same code lists as the validator.
// node scripts/openapi.mjs > openapi.json
import { DIAG, ERRORS, STAGES } from '../protocol.mjs'

const ref=name=>({$ref:'#/components/schemas/'+name})
const one=(...values)=>({enum:values})
const obj=(properties,optional=[])=>({type:'object',additionalProperties:false,
  required:Object.keys(properties).filter(k=>!optional.includes(k)),properties})
const text={type:'string'}, count={type:'integer',minimum:0}
const time={type:'string',format:'date-time',pattern:'^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{3})?Z$'}
const uuid={type:'string',format:'uuid'}
const ver={type:'string',pattern:'^[a-zA-Z0-9._+-]{1,40}$'}
const platform=one('ios','android'), env=one('dev','staging','prod')
const model={type:'string',minLength:1,maxLength:96}
const scope=one('ready','prompt'), path=one('ios_gl','android_gl','android_stream')
const ratio={type:['number','null'],minimum:0,maximum:1}
const project=one('timeprint'), raw={type:'integer',minimum:-2147483648,maximum:2147483647}
const fields={event_id:uuid,op_id:uuid,rev:one(2),occurred_at:time,context:ref('Context')}
function event(type_id,fail) {
  const camera=[1102,1103,1105].includes(type_id)
  const props={
    ...((camera||type_id===1003)?{scope}:{}),
    ...(camera?{entry:type_id===1102?one('direct'):one('direct','navigate','resume','switch'),path,opened_at:time}:{}),
    ...(fail?{stage:one(...STAGES[type_id]),raw_code:raw,diag:ref('Diag'+type_id)}:{})
  }
  return obj({...fields,type_id:one(type_id),result:one(fail?'fail':'ok'),
    ...(fail?{error_code:one(...ERRORS[type_id])}:{}),
    duration_ms:{...count,maximum:259200000}, props:obj(props,Object.keys(props))},
    [1003,1102].includes(type_id)?['props']:['props','duration_ms'])
}

const pagination={offset:count,limit:{type:'integer',minimum:1,maximum:500}}
const info={from:count,to:count,scope:one('ready','prompt','all'),as_of:count,truncated:{type:'boolean'}}
const camera={opens:count,first_timeout:count,stalls:count,affected:count,affected_installs:count,
  open_failures:count,unpaired_stalls:count,black_rate:ratio}
const failures={failures:count,affected_installs:count}
const models={platform,manufacturer:text,model,version:ver,build:ver,os_version:ver,path:text,
  ...camera,last_seen_ms:count}
const reasons={type_id:one(1103,1105,1202,1503),state:text,error_code:text,stage:{type:['string','null']},
  raw_code:{type:['integer','null']},...failures,last_seen_ms:count,share:ratio}
const page=(view,row)=>obj({...info,...pagination,view:one(view),total:count,rows:{type:'array',items:obj(row)}})
const metric={type:['number','null'],minimum:0}
const nullable=field=>({anyOf:[field,{type:'null'}]})
const timingRange=nullable({type:'array',items:{type:'number',minimum:0},minItems:2,maxItems:2})
const bucket={type:'array',minItems:3,maxItems:3,prefixItems:[
  {...count,maximum:259200000},{...count,maximum:259200000},{type:'integer',minimum:1,maximum:1000000}]}
const launchFields=os=>({...fields,type_id:one(1004),result:one('ok'),
  context:{allOf:[ref('Context'),{properties:{platform:one(os)}}]}})
const failureRow={occurred_at:time,platform,manufacturer:text,model,os_version:ver,version:ver,build:ver,
  type_id:reasons.type_id,error_code:text,stage:nullable(text),raw_code:nullable(raw),
  duration_ms:nullable(count),entry:nullable(text),path:nullable(path),scope:nullable(scope),
  diag:nullable({anyOf:Object.keys(DIAG).map(k=>ref('Diag'+k))})}
const failurePage=page('failures',failureRow)
failurePage.properties.limit={...pagination.limit,maximum:100}
const schemas={
  ...Object.fromEntries(Object.entries(DIAG).map(([k,v])=>['Diag'+k,{...obj(v,Object.keys(v)),minProperties:1}])),
  TicketRequest:obj({project,env,platform,install_key:uuid}),
  Ticket:obj({token:text,expires_at:time}),
  Context:obj({platform,install_key:uuid,manufacturer:{...model,maxLength:64},model,
    os_version:ver,version:ver,build:ver}),
  Event:{oneOf:[event(1003,false),event(1102,false),event(1103,false),
    ...[1103,1105,1202,1503].map(k=>event(k,true)),
    obj({...launchFields('android'),duration_ms:{...count,maximum:259200000},props:obj({})},['props']),
    obj({...launchFields('ios'),props:obj({period_start:time,buckets:{type:'array',minItems:1,maxItems:256,
      items:bucket,description:'Ordered disjoint millisecond buckets [lo,hi,count], at most 1000000 samples per report.'}})})]},
  Batch:obj({schema_version:one(2),source:one('mobile'),project,env,batch_id:uuid,sent_at:time,
    events:{type:'array',minItems:1,maxItems:50,items:ref('Event')}}),
  Receipt:obj({batch_id:uuid,results:{type:'array',items:obj({event_id:uuid,
    status:one('accepted','duplicate','rejected','retry'),code:text,retry_after_s:count},['code','retry_after_s'])}}),
  Speed:obj({samples:count,avg_ms:metric,p50_ms:metric,p90_ms:metric}),
  Report:{oneOf:[obj({...info,view:one('summary'),app_ready:{...ref('Speed'),deprecated:true},camera_frame:ref('Speed'),
      android_cold_ttid:ref('Speed'),ios_first_draw:obj({samples:count,avg_ms_range:timingRange,p50_ms_range:timingRange,p90_ms_range:timingRange}),
      camera:obj(camera),photo_fail:obj(failures),team_fail:obj(failures)}),
    page('models',models),page('reasons',reasons),failurePage]},
  Error:obj({code:text})
}
const json=schema=>({'application/json':{schema}})
function responses(schema,asCSV=false) {
  const content=json(schema)
  if (asCSV) content['text/csv']={schema:text}
  return {
    200:{description:'Success',content},
    default:{description:'Request failed. Do not acknowledge events on a non-200 response.',
      headers:{'Retry-After':{schema:count,description:'Seconds to wait when rate-limited or paused'}},content:json(ref('Error'))}
  }
}
const post=(operationId,body,result,security=[])=>({post:{operationId,security,
  requestBody:{required:true,content:json(ref(body))},responses:responses(ref(result))}})
const params={from:count,to:count,scope:info.scope,view:one('summary','models','reasons','failures'),format:one('json','csv'),
  type_id:{...reasons.type_id,type:'integer',description:'Only for view=failures. The page size is at most 100 for this view.'},
  ...pagination,platform,version:ver,build:ver,os_version:ver,model,path}
const api={
  openapi:'3.1.0',info:{title:'Timeprint client quality',version:'2.1.0',
    description:'UTC milliseconds, [from,to). Batch JSON accepts gzip. Refer to wire.md for binding, retention and ACK rules.'},
  servers:[{url:'/client-quality'},{url:'/'}],
  paths:{
    '/healthz':{get:{operationId:'checkHealth',responses:responses(obj({ok:{type:'boolean'},enabled:{type:'boolean'}}))}},
    '/v2/tickets':post('createTicket','TicketRequest','Ticket'),
    '/v2/batches':post('ingestBatch','Batch','Receipt',[{upload:[]}]),
    '/v1/quality/report':{get:{operationId:'qualityReport',security:[{internal:[]}],
      parameters:Object.entries(params).map(([name,schema])=>({in:'query',name,schema})),
      responses:responses(ref('Report'),true)}}
  },
  components:{schemas,securitySchemes:{upload:{type:'http',scheme:'bearer'},internal:{type:'http',scheme:'bearer'}}}
}

process.stdout.write(JSON.stringify(api,null,2)+'\n')
