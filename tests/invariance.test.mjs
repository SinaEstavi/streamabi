import test from "node:test";
import assert from "node:assert/strict";
import {
  partitions, generatePartitions, checkChunkInvariant, assertChunkInvariant, ChunkInvariantError,
  shrinkCounterexample, createSSEDecoder, canonicalJson, fromAsyncDecoder, StreamAbiError,
  findInterestingOffsets, SYNTHETIC_FIXTURES,
} from "../dist/index.js";
import {buggyDecoder} from "../dist/demo.js";

const bytes = Buffer.from("data: س€🦊\r\ndata:x\r\n\r\n");
for (const mode of ["single","1byte","mid-utf8","mid-crlf","boundaries","single-cuts","sampled","auto","exhaustive"]) {
  test("reference + oracle + byte identity / "+mode, async () => {
    const small = mode === "exhaustive";
    const input = small ? Buffer.from("data:x\n\n") : bytes;
    const cases = [...partitions(input,{mode})];
    assert.ok(cases.length > 0);
    for (const p of cases) assert.deepEqual(Buffer.concat(p),input);
    const r = await assertChunkInvariant(input,createSSEDecoder,{
      mode, expected:[{data:small?"x":"س€🦊\nx",event:"message"}],
    });
    assert.equal(r.cases,cases.length);
    assert.equal(r.oracleChecked,true);
    if (small) assert.equal(r.cases,128);
  });
}
test("every interior UTF-8 byte, CRLF, and DONE boundary pair", () => {
  const b = Buffer.from("س€🦊\r\ndata: [DONE]\n\n");
  const cuts = mode => generatePartitions(b,{mode}).cases.map(c=>c.offsets);
  assert.deepEqual(cuts("mid-utf8"),[[1,3,4,6,7,8]]);
  assert.deepEqual(cuts("mid-crlf"),[[10]]);
  assert.equal(cuts("single-cuts").length,b.length-1);
  const points = findInterestingOffsets(b);
  for(const i of [1,10, ...Array.from({length:11},(_,i)=>12+i),24]) assert.ok(points.includes(i));
  const pairs = new Set(cuts("boundaries").map(p=>p.join(",")));
  for(const x of points){
    assert.ok(pairs.has(String(x)));
    for(const y of points) if (x<y) assert.ok(pairs.has(x+","+y));
  }
});
test("unique seeded sampling saturates small spaces", () => {
  const sample = (seed,b=bytes) => generatePartitions(b,{mode:"sampled",sampleCount:80,seed}).cases.map(c=>c.offsets.join(","));
  assert.deepEqual(sample(0),sample(0));
  assert.notDeepEqual(sample(0),sample(42));
  assert.equal(new Set(sample(42)).size,80);
  assert.equal(new Set(sample(1, Buffer.alloc(5))).size,16);
});
test("impossible exhaustive rejects with typed exit 2 and no downgrade",async()=>{
  assert.throws(()=>partitions(Buffer.alloc(13),{mode:"exhaustive"}),StreamAbiError);
  await assert.rejects(checkChunkInvariant(bytes,createSSEDecoder,{mode:"exhaustive"}),{exitCode:2,code:"EXHAUSTIVE_TOO_LARGE"});
  assert.equal(generatePartitions(Buffer.alloc(12),{mode:"exhaustive",maxCases:2048}).cases.length,2048);
  assert.throws(()=>generatePartitions(Buffer.alloc(12),{mode:"exhaustive",maxCases:100}),{exitCode:2});
});
test("hard bounds and actual replay accounting", async()=>{
  assert.throws(()=>partitions(Buffer.alloc(65537)),{exitCode:2});
  const r = await checkChunkInvariant(bytes,createSSEDecoder,{mode:"1byte",maxAggregateReplayBytes:2*bytes.length});
  assert.equal(r.code,"BUDGET_EXCEEDED");
  assert.equal(r.aggregateReplayBytes,bytes.length*2);
  assert.equal(r.ok,false);
  const hang = () => ({push:()=>new Promise(()=>{}),end:()=>[]});
  assert.equal((await checkChunkInvariant(bytes,hang,{timeBudgetMs:20})).code,"BUDGET_EXCEEDED");
  const many = generatePartitions(Buffer.alloc(65536,58),{mode:"boundaries"});
  assert.ok(many.aggregateReplayBytes<=16777216 && many.truncatedByBudget);
});
const constant = v => () => ({push:()=>[],end:()=>[v]});
test("canonical JSON is structural and rejects cycles, holes and non-finite numbers",async()=>{
  assert.equal(canonicalJson({b:1,a:{x:true}}),canonicalJson({a:{x:true},b:1}));
  assert.notEqual(canonicalJson([1,2]),canonicalJson([2,1]));
  assert.notEqual(canonicalJson("é"),canonicalJson("e\u0301"));
  const cycle = {}; cycle.x=cycle;
  for(const x of [cycle,NaN,Infinity,undefined,new Array(4),new Date(),1n]){
    assert.throws(()=>canonicalJson(x));
    assert.equal((await checkChunkInvariant(bytes,constant(x))).code,"NON_CANONICAL_OUTPUT");
  }
});
test("factory shared instance and shared closure caught",async()=>{
  let count=0;
  const decoder = constant("same")();
  for(const factory of [()=>decoder,()=>({push:()=>[],end:()=>[++count]})]){
    assert.equal((await checkChunkInvariant(bytes,factory)).code,"SHARED_STATE");
  }
});
test("consistently wrong output needs an independent oracle",async()=>{
  const factory=constant({CANARY_KEY:"CANARY_VALUE"});
  assert.equal((await checkChunkInvariant(bytes,factory)).ok,true);
  const report = await checkChunkInvariant(bytes,factory,{expected:[{}]});
  assert.equal(report.code,"ORACLE_MISMATCH");
  assert.doesNotMatch(JSON.stringify(report),/CANARY/);
  await assert.rejects(assertChunkInvariant(bytes,factory,{expected:[]}), ChunkInvariantError);
});
test("raw decoder exceptions are redacted on baseline, push, end and async rejection",async()=>{
  const fail=()=>{ throw Error("CANARY_THROW") };
  for(const factory of [fail,()=>({push:fail,end:()=>[]}),()=>({push:()=>[],end:fail}),fromAsyncDecoder(async()=>fail())]){
    await assert.rejects(assertChunkInvariant(bytes,factory),err=>{
      assert.equal(err.code,"DECODER_THROW");
      assert.equal(err.exitCode,1);
      assert.doesNotMatch(err.message+JSON.stringify(err), /CANARY_THROW/);
      return true;
    });
  }
});
test("copied bytes isolate Buffer slices, consumers and separate async iterators", async()=>{
  const original=Buffer.from(bytes);
  const factory=fromAsyncDecoder(async chunks=>{
    const data=[];
    for await(const b of chunks) b.fill(0);
    for await(const b of chunks) data.push(b);
    return [Buffer.concat(data).toString()];
  });
  await assertChunkInvariant(bytes,factory,{expected:[original.toString()]});
  assert.deepEqual(bytes,original);
});
test("shrink to a single cut with matching hashes and path, including split-only throws",async()=>{
  for(const factory of [buggyDecoder,()=>({push(chunk){if(chunk.length<bytes.length)throw Error("CANARY");return []},end:()=>[]})]){
    const r=await checkChunkInvariant(bytes,factory,{mode:"1byte"});
    assert.equal(r.code,factory===buggyDecoder?"CHUNK_MISMATCH":"DECODER_THROW");
    assert.equal(r.shrinkComplete,true);
    assert.equal(r.counterexample.offsets.length,1);
    assert.doesNotMatch(JSON.stringify(r),/CANARY/);
    const c=await shrinkCounterexample(bytes,factory,r.counterexample.offsets);
    assert.deepEqual(c,r.counterexample);
    assert.match(c.expectedHash,/^[a-f0-9]{8}$/);
    assert.match(c.actualHash,/^[a-f0-9]{8}$/);
  }
});
test("turn tolerates resegmented deltas, events detects them, normalize can override",async()=>{
  const {sse,provider}=SYNTHETIC_FIXTURES.anthropic;
  const factory=()=> {
    let pushes=0;
    return {push(){pushes++;return []},end(){
      const d = createSSEDecoder();
      const events = d.push(Buffer.from(sse));
      const delta = events.findIndex(e=>e.data.includes("thinking_delta"));
      if(pushes>1) events.splice(delta,0,{event:"content_block_delta",data:JSON.stringify({
        type:"content_block_delta",index:0,delta:{type:"thinking_delta",thinking:""},
      })});
      return events;
    }};
  };
  const opts={mode:"mid-utf8",provider};
  await assertChunkInvariant(sse,factory,opts);
  assert.equal((await checkChunkInvariant(sse,factory,{...opts,compare:"events"})).code,"CHUNK_MISMATCH");
  await assertChunkInvariant(sse,factory,{...opts,normalize:events=>events.at(-1)});
});
test("replay cap reserves both baselines and cannot silently trim exhaustive",async()=>{
  const bytes=Buffer.from("data:x\n\n");
  const partial=await checkChunkInvariant(bytes,createSSEDecoder,{
    mode:"single-cuts",maxAggregateReplayBytes:bytes.length*5,
  });
  assert.equal(partial.ok,true);
  assert.equal(partial.truncatedByBudget,true);
  assert.equal(partial.cases,3);
  assert.equal(partial.aggregateReplayBytes,bytes.length*5);
  await assert.rejects(checkChunkInvariant(bytes,createSSEDecoder,{
    mode:"exhaustive",maxAggregateReplayBytes:bytes.length*128,
  }),{exitCode:2,code:"EXHAUSTIVE_EXCEEDS_REPLAY_BUDGET"});
});
test("shrinking never spends the next unavailable replay",async()=>{
  const r=await checkChunkInvariant(bytes,buggyDecoder,{mode:"1byte",maxAggregateReplayBytes:3*bytes.length});
  assert.equal(r.code,"CHUNK_MISMATCH");
  assert.equal(r.shrinkComplete,false);
  assert.equal(r.truncatedByBudget,true);
  assert.equal(r.aggregateReplayBytes,3*bytes.length);
});
test("normalizer errors, non-JSON oracles and dynamic keys are safe",async()=>{
  const factory=constant({CANARY:1});
  const normalize=()=>{throw Error("CANARY")};
  const r=await checkChunkInvariant(bytes,factory,{normalize});
  assert.equal(r.code,"NON_CANONICAL_OUTPUT");
  assert.doesNotMatch(JSON.stringify(r),/CANARY/);
  await assert.rejects(checkChunkInvariant(bytes,factory,{expected:{CANARY:NaN}}),{code:"INVALID_ORACLE"});
  assert.equal((await checkChunkInvariant(bytes,factory,{expected:[{CANARY:2}]})).counterexample.firstDiffPath,"$[0][*]");
});
