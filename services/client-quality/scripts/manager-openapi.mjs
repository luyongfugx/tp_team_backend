// Run node scripts/manager-openapi.mjs > manager-openapi.json after generating openapi.json.
// All examples are synthetic. Keep the failure allowlists aligned with the ingestion API.
import { readFileSync } from 'node:fs'
const src = JSON.parse(readFileSync(new URL('../openapi.json',import.meta.url))).components.schemas
const [summary,models,reasons,failures] = src.Report.oneOf.map(v=>v.properties)
const ref = name => ({$ref:'#/components/schemas/'+name})
const obj = p => ({type:'object',additionalProperties:false,required:Object.keys(p),properties:p})
const choices = (...xs)=>({enum:xs})
const opt = s => ({anyOf:[s,{type:'null'}]})
const arr = (items,cap)=>({type:'array',items,maxItems:cap})
const instant = {type:'string',format:'date-time'}
const token = {type:'string',pattern:'^[A-Za-z0-9_-]{32}$'}
const day = choices('today','yesterday'), platform = choices('android','ios')
const fields = {camera_frame:ref('Speed'),camera:ref('Camera'),photo_fail:ref('Failed'),team_fail:ref('Failed')}
const meta = {day, timezone:choices('Asia/Shanghai'),scope:choices('ready'),generated_at:instant,
  freshness:choices('fresh','stale')}
const both = obj({window:ref('Window'),android:ref('Android'),ios:ref('IOS')})
const versioned = os => opt(obj({version:models.rows.items.properties.version,build:models.rows.items.properties.build,
  metrics:ref(os==='android'?'Android':'IOS')}))
const failedRow = structuredClone(failures.rows.items)
failedRow.allOf=[1103,1105,1202,1503].map(id=>({
  if:{properties:{type_id:{const:id}}}, then:{properties:{diag:opt(ref('Diag'+id))}}
}))
const schemas = {
  Grant:obj({access_token:{type:'string',pattern:'^qm1_[A-Za-z0-9_-]{43}$'},token_type:choices('Bearer'),expires_at:instant,
    permissions:{type:'array',items:choices('overview','failures'),minItems:1,maxItems:2,uniqueItems:true}}),
  Window:obj({from:instant,to:instant}), Speed:src.Speed, RangeSpeed:summary.ios_first_draw,
  Camera:summary.camera, Failed:summary.photo_fail,
  Android:obj({android_cold_ttid:ref('Speed'),...fields}), IOS:obj({ios_first_draw:ref('RangeSpeed'),...fields}),
  Slice:both,
  Overview:obj({...meta,current:ref('Slice'),previous_week:opt(ref('Slice')),
    comparison:choices('matched','missing','truncated','empty_window'),
    business:obj({status:choices('not_connected')})}),
  Versions:{oneOf:['android','ios'].map(os=>obj({...meta,window:ref('Window'),platform:choices(os),
    current:versioned(os),previous:versioned(os)}))},
  Model:models.rows.items, Reason:reasons.rows.items,
  Breakdown:{oneOf:['models','reasons'].map(view=>obj({...meta,platform,window:ref('Window'),view:choices(view),
    more_groups:{type:'boolean'},rows:arr(ref(view==='models'?'Model':'Reason'),view==='models'?20:30)}))},
  ...Object.fromEntries([1103,1105,1202,1503].map(id=>['Diag'+id,src['Diag'+id]])),
  Failure:failedRow,
  FailurePage:obj({day,window:ref('Window'),platform,type_id:choices(1103,1105,1202,1503),scope:choices('ready'),
    as_of:instant,rows:arr(ref('Failure'),20),next_cursor:opt(token)}),
  Problem:obj({code:choices('invalid_query','unauthorized','forbidden','cursor_expired','rate_limited','busy','unavailable'),
    request_id:{type:'string',minLength:1,maxLength:80}})
}
const today={from:'2026-12-25T16:00:00Z',to:'2026-12-26T04:00:00Z'}
const previous={from:'2026-12-18T16:00:00Z',to:'2026-12-19T04:00:00Z'}
const header={day:'today',timezone:'Asia/Shanghai',scope:'ready',generated_at:'2026-12-26T04:02:00Z',freshness:'fresh'}
const cam=(n,t,s,i,f,u)=>({opens:n,first_timeout:t,stalls:s,affected:t+s,affected_installs:i,open_failures:f,
  unpaired_stalls:u,black_rate:n?(t+s)/n:null})
const speed=(samples,avg_ms,p50_ms,p90_ms)=>({samples,avg_ms,p50_ms,p90_ms})
const apple=(samples,avg_ms_range,p50_ms_range,p90_ms_range)=>({samples,avg_ms_range,p50_ms_range,p90_ms_range})
const failed=(failures,affected_installs)=>({failures,affected_installs})
const android=(android_cold_ttid,camera_frame,camera,photo_fail,team_fail)=>({android_cold_ttid,camera_frame,camera,photo_fail,team_fail})
const ios=(ios_first_draw,camera_frame,camera,photo_fail,team_fail)=>({ios_first_draw,camera_frame,camera,photo_fail,team_fail})
const simulated={
  ...header,current:{window:today,
  android:android(speed(8460,715,640,1190),speed(18650,1150,990,1820),cam(25000,30,20,42,3,1),failed(26,21),failed(50,31)),
  ios:ios(apple(720,[470,550],[400,500],[700,800]),speed(13300,950,830,1440),cam(18000,10,8,17,1,0),failed(11,10),failed(19,16))},
  previous_week:{window:previous,
  android:android(speed(7520,690,610,1110),speed(16900,1090,925,1740),cam(23000,16,7,19,2,0),failed(22,18),failed(46,36)),
  ios:ios(apple(810,[460,540],[400,500],[700,800]),speed(12700,943,820,1420),cam(17000,9,8,15,1,0),failed(14,11),failed(16,12))},
  comparison:'matched',business:{status:'not_connected'}}
const zero = [speed(0,null,null,null),cam(0,0,0,0,0,0),failed(0,0),failed(0,0)]
const empty = {...header,generated_at:'2026-12-25T16:01:00Z',current:{window:{from:today.from,to:today.from},
  android:android(zero[0],...zero),ios:ios(apple(0,null,null,null),...zero)},
  previous_week:null,comparison:'empty_window',business:{status:'not_connected'}}
const app={platform:'android',manufacturer:'Example',model:'Demo A',os_version:'15',version:'4.4.0',build:'4401'}
const focus={...header,platform:'android',window:today}
const last_seen_ms=Date.parse('2026-12-26T03:23:00Z')
const samples={
  session:{access_token:'qm1_'+('f'.repeat(43)),token_type:'Bearer',expires_at:'2026-12-26T04:17:00Z',permissions:['overview','failures']},
  overview:simulated,stale:{...simulated,freshness:'stale'},empty,
  versions:{...focus,
   current:{version:'4.4.0',build:'4401',metrics:android(speed(5300,737,652,1230),speed(10000,1220,1040,1900),cam(15000,23,16,34,2,1),failed(17,13),failed(28,18))},
   previous:{version:'4.3.9',build:'4390',metrics:android(speed(3160,678,622,1120),speed(8650,1069,941,1730),cam(10000,7,4,8,1,0),failed(9,8),failed(22,13))}},
  models:{...focus,view:'models',more_groups:true,rows:[{...app,path:'android_gl',...cam(500,4,1,4,0,0),last_seen_ms}]},
  reasons:{...focus,view:'reasons',more_groups:true,rows:[{type_id:1503,state:'failure',error_code:'network',stage:'cos',
    raw_code:null,failures:20,affected_installs:17,last_seen_ms,share:0.4}]},
  failures:{day:'today',window:today,as_of:'2026-12-26T04:02:02Z',platform:'android',type_id:1503,scope:'ready',next_cursor:null,
    rows:[{...app,type_id:1503,occurred_at:'2026-12-26T03:23:00Z',error_code:'network',stage:'cos',raw_code:null,
      duration_ms:null,entry:null,path:null,scope:null,diag:{steps:['queued','read_file','cos','failed'],network:'offline',retries:3,file_present:true}}]},
  busy:{code:'busy',request_id:'mock-request-01'}
}

const hdr=(schema,description)=>({required:true,schema,description})
const retry={'Retry-After':hdr({type:'integer',minimum:1},'单位为秒，最早可再次请求的时间间隔。')}
const tag={ETag:hdr({type:'string'},'对应授权范围内同一份表述。'),
  'X-Check-After':hdr({type:'integer',minimum:1,maximum:1800},'从响应开始计算的秒数。客户端不得提前轮询。')}
const cache={'Cache-Control':hdr(choices('private, no-cache'),'仅允许私有缓存重新验证。')}
const noStore={'Cache-Control':hdr(choices('private, no-store'),'凭证、明细及错误不入持久缓存。')}
const json=(name,names=[])=>({'application/json':{schema:ref(name),
  ...(names.length?{examples:Object.fromEntries(names.map(k=>[k,{value:samples[k]}]))}:{})}})
const failure=(description,wait=false)=>({description,headers:{...noStore,...(wait?retry:{})},content:json('Problem')})
const errors={
  400:failure('未知、重复或不允许的参数'),
  401:failure('缺少有效凭证、密钥错误或授权过期'),
  403:failure('包名缺失、重复、不符或无此权限'),
  429:failure('达到访问预算',true),
  503:{...failure('读资源正忙或无可用快照',true),content:json('Problem',['busy'])}}
const unchanged={description:'仅限新鲜快照命中且客户端已有响应体。没有响应体。',headers:{...cache,...tag}}
const query=(name,schema,description,required=true)=>({in:'query',name,required,schema,description})
const d=query('day',{...day,default:'today'},'北京时间自然日。',false)
const p=query('platform',platform,'平台')
const bundle={in:'header',name:'X-TP-Bundle-ID',required:true,schema:choices('net.timeprint.console'),
  description:'启用包名检查时须且只能提供 1 次，仍需有效的 Bearer 凭证。旧部署可不启用。'}
const revalidate={in:'header',name:'If-None-Match',required:false,schema:{type:'string'},description:'仅复用当前账号、权限和参数已有的实体标签。'}
const read=(operationId,summary,description,params,type,examples,cached=true)=>({
  get:{operationId,summary,description,security:[{personalReadKey:[]},{managerGrant:[]}],parameters:[bundle,...params,...(cached?[revalidate]:[])],
    responses:{200:{description:cached?'读取共享快照，freshness=stale 时展示上次成功时间。':'按发生时间倒序，最多 20 条。',headers:cached?{...cache,...tag}:noStore,content:json(type,examples)},
    ...(cached?{304:unchanged}:{410:failure('游标过期。返回第一页重新获取。')}),...errors}}})
const base='/client-quality/v1/manager/'
const api={openapi:'3.1.0',
  info:{title:'TP Manager · Timeprint 指标只读查询',version:'1.1.0',
    description:'同域 HTTPS 路由。所有示例均为合成，列表节选。个人只读密钥直接 GET，无需 Teams 登录。也可使用已授权管理员换取的临时凭证。接口按生产启用包名校验描述。统计窗口左闭右开，按 Asia/Shanghai 划界，响应时间采用 UTC。禁止未知参数、重复参数、任意时间区间及强制刷新。'},
  paths:{
    [base+'session']:{post:{operationId:'createQualityGrant',summary:'以现有 TP 管理员登录态按需换取短期只读凭证',
      description:'无请求体。只读权限最长 900 秒，受原登录态限制。不接受个人只读密钥或采集凭证。未配置管理员时禁用。',security:[{teamSession:[]}],parameters:[bundle],
      responses:{200:{description:'仅保存在当前账号内存。',headers:noStore,content:json('Grant',['session'])},...errors}}},
    [base+'overview']:read('getOverview','双端概览及上周同时段','默认今日。每份快照 4 次以内的汇总。昨日只按需获取。',[d],'Overview',['overview','empty','stale']),
    [base+'versions']:read('getVersions','指定平台当前灰度版本和上一稳定版本','同一时段内比较，服务端配置 version+build。未配置的版本返回 null。',[d,p],'Versions',['versions']),
    [base+'breakdown']:read('getBreakdown','黑屏相关机型或失败原因','全版本。models 按机型、系统、版本、构建和路径分组，取前 20 组。reasons 每个 (type_id,state) 最多 5 组。',[d,p,query('view',choices('models','reasons'),'选择一种报表')],'Breakdown',['models','reasons']),
    [base+'failures']:read('getFailures','脱敏失败记录','仅向开启独立明细权限的个人密钥或管理员提供。今日或昨日的全部版本。游标绑定首屏时的数据范围，5 分钟过期。仅支持点按翻页。',[d,p,query('type_id',{type:'integer',enum:[1103,1105,1202,1503]},'1103 相机打开失败或首帧超时，1105 预览卡死，1202 拍照失败，1503 Teams 上传最终失败。'),query('cursor',token,'下一页游标，首页省略。',false)],'FailurePage',['failures'],false)
  },
  components:{securitySchemes:{
    teamSession:{type:'http',scheme:'bearer',description:'TP Manager 已有 Teams 登录凭证，仅用于换取授权。'},
    personalReadKey:{type:'http',scheme:'bearer',bearerFormat:'qro1_[0-9a-f]{64}',description:'个人只读密钥，直接用于 4 个 GET 接口，不调用 session。默认关闭失败明细。'},
    managerGrant:{type:'http',scheme:'bearer',description:'有范围和时效的统计只读凭证。'}
  },schemas}}
process.stdout.write(JSON.stringify(api,null,2)+'\n')
