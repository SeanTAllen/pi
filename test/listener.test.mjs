import {test} from 'node:test'
import assert from 'node:assert/strict'
import {classify,listen,client} from '../src/listener.mjs'

const span='<span data-user-id="42" class="user-mention">@Bot</span>'
const mention=(id=1,content=span)=>({id,type:'message',flags:['mentioned'],message:{id:id+10,sender_id:8,type:'direct',content}})
const topic=()=>({...mention(),flags:[],message:{type:'stream',sender_id:8,id:10}})
test('personal flags and rendered identity must agree',async()=>{
  assert.equal(await classify(mention(),42),'mention')
  for(const tag of ['blockquote','pre','code']){
    const quote='<'+tag+'>'+span+'</'+tag+'>'
    assert.equal(await classify(mention(1,quote),42),undefined)
    assert.equal(await classify(mention(1,quote+span),42),'mention')
  }
  assert.equal(await classify(mention(1,span.replace('user-mention','silent user-mention')),42),undefined)
  assert.equal(await classify(mention(),43),undefined)
  assert.equal(await classify({...mention(),flags:[]},42),undefined)
  assert.equal(await classify({...mention(),type:'update_message'},42),undefined)
})
test('broadcast, self and non-channel',async()=>{
  const event={...topic(),flags:['stream_wildcard_mentioned']}
  assert.equal(await classify(event,42,async()=>({messages:[]})),'mention')
  assert.equal(await classify(event,8),undefined)
  assert.equal(await classify({...mention(),flags:event.flags},42),undefined)
})
test('topic lookup follows message ID, then current follow state',async()=>{
  const queries=[]
  const lookup=async(path,q)=>{queries.push(q);return {messages:q.message_ids?[{id:10}]:[]}}
  assert.equal(await classify(topic(),42,lookup),'topic reply')
  assert.deepEqual(queries[0].narrow,[{operator:'with',operand:'10'},{operator:'sender',operand:42}])
  assert.deepEqual(queries[1].narrow,[{operator:'is',operand:'followed'}])
  assert.equal(await classify(topic(),42,async()=>({messages:[]})),undefined)
  assert.equal(await classify(topic(),42,async()=>{throw {status:404}}),undefined)
})
async function simulate(sequence,replace) {
  const controller=new AbortController(),calls=[],states=[],notices=[],delays=[]
  const api=async(path,args)=>{
    calls.push([path,args])
    if(!sequence.length){controller.abort();return {}}
    const next=sequence.shift()
    if(next.status)throw next
    return next
  }
  await listen({api,bot:42,signal:controller.signal,status:s=>states.push(s),
    notice:n=>notices.push(n.id),onGap:()=>notices.push("gap"),wait:async ms=>delays.push(ms),refresh:replace?()=>api:undefined})
  return {calls,states,notices,delays}
}
const verify=[{is_bot:true,user_id:42},{zulip_feature_level:517}]
test('retry preserves batch and cursor, expiry warns and resets',async()=>{
  const r=await simulate([...verify,{queue_id:'q',events:[topic(),mention(2)]},
    {status:503},{messages:[{id:1}]},{status:429,retry:9},
    {events:[mention(2),mention(3)]},{status:400,code:'BAD_EVENT_QUEUE_ID'},
    {queue_id:'r',events:[mention(0)]}])
  assert.deepEqual(r.notices,[10,12,13,10])
  assert.deepEqual(r.delays,[1000,9000])
  assert.deepEqual(r.calls[5][1],{queue_id:'q',last_event_id:2})
  assert.deepEqual(r.calls[6],r.calls[5])
  assert.equal(r.calls[8][1].dont_block,true)
  assert.deepEqual(r.calls[9][1],{queue_id:'r',last_event_id:0,dont_block:true})
  assert(r.states.some(s=>s.includes('expired')))
})
test('stop on wrong identity and recheck after refresh',async()=>{
  const wrong={is_bot:true,user_id:7}
  for(const seq of [[wrong],[...verify,{status:401},wrong]]){
    const r=await simulate(seq,true)
    assert.deepEqual(r.states,['Wrong bot'])
  }
  const r=await simulate([...verify,{status:401}])
  assert.deepEqual(r.states,['Refresh the bot profile'])
})
test('body transport failure retries the same event cursor',async t=>{
  const controller=new AbortController()
  const broken={ok:true,status:200,json:async()=>{throw new DOMException('late timeout','TimeoutError')}}
  const replies=[...verify,{queue_id:'original',events:[mention(1)]},broken]
  const requests=[]
  t.mock.method(globalThis,'fetch',async url=>{
    requests.push(new URL(url).search)
    if (!replies.length) controller.abort()
    const next=replies.shift()
    return next===broken?broken:Response.json({result:'success',...next})
  })
  const api=client({site:'https://example.invalid',email:'fixture',key:'fixture'},controller.signal)
  await listen({api,bot:42,signal:controller.signal,status:()=>{},notice:()=>{},wait:async()=>{}})
  assert.equal(requests.length,5)
  assert.equal(requests[3],requests[4])
  assert.match(requests[4],/last_event_id=1/)
})

test('warn once per gap until a successful poll',async()=>{
  const expired={status:400,code:'BAD_EVENT_QUEUE_ID'}
  const fresh=()=>({queue_id:'new',events:[]})
  const r=await simulate([...verify,fresh(),expired,fresh(),expired,fresh(),{events:[mention(3)]},expired])
  assert.deepEqual(r.delays,[1000])
  assert.deepEqual(r.notices,['gap',13])
  assert.equal(r.states.filter(s=>s.includes('expired')).length,2)
})

test('HTTP request timeout retries without replacing the queue', async () => {
  const r = await simulate([...verify, {queue_id:'keep',events:[mention(3)]},
    {status:408}, {events:[mention(4)]}])
  assert.deepEqual(r.calls[3],['events',{queue_id:'keep',last_event_id:3}])
  assert.deepEqual(r.calls[4],r.calls[3])
  assert.deepEqual(r.notices,[13,14])
  assert.deepEqual(r.delays,[1000])
})

test('a successful lookup retry restores listening before the next poll', async () => {
  const r = await simulate([...verify, {queue_id:'keep',events:[topic()]},
    {status:503},{messages:[{id:2}]}])
  assert.deepEqual(r.notices,[10])
  assert.equal(r.states.at(-1),'Listening')
})
