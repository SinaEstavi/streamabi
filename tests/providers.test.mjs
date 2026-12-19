import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync, readdirSync} from "node:fs";
import {
  SYNTHETIC_FIXTURES, loadBundledHistoryFixture, verifySSE, verifyHistory,
  assembleTurn, createSSEDecoder, decodeSse, assertChunkInvariant,
} from "../dist/index.js";

const events = f => decodeSse(f.sse).events.map(e=>JSON.parse(e.data));
const wire = frames => frames.map(f=>"data: "+JSON.stringify(f)+"\n\n").join("");
const check = (f,e) => verifySSE(wire(e), f.provider, f);
const replay = (f,history) => verifyHistory(history,f.provider,{...f,stream:f.sse});
for(const [name,f] of Object.entries(SYNTHETIC_FIXTURES)) {
  test(name+" valid wire, raw Turn-2, embedded baseline and bytewise",async()=>{
    assert.equal(verifySSE(f.sse, f).ok,true);
    const turn = assembleTurn(f.provider,decodeSse(f.sse).events,f);
    assert.equal(verifyHistory(f.history.turn2Request,f.provider,{...f,expected:turn}).ok,true);
    assert.equal(verifyHistory(f.history,f).compared,true);
    assert.equal(replay(f,f.history).ok,true);
    await assertChunkInvariant(f.sse,createSSEDecoder,{...f,expected:turn,mode:"1byte"});
  });
  for(const [variant,code] of Object.entries({
    "drop-sig":"OPAQUE_FIELD_LOST","alter-sig":"SIGNATURE_MUTATED","reorder-blocks":"BLOCK_ORDER_DRIFT",
  })){
    test(name+" "+variant+" via stream and local baseline",()=>{
      const h=loadBundledHistoryFixture(name,variant).payload;
      assert.equal(replay(f,h).code,code);
      assert.equal(verifyHistory(h,f).code,code);
      assert.equal(replay(f,h.turn2Request).code,code);
    });
  }
}
const a=SYNTHETIC_FIXTURES.anthropic;
test("Anthropic lifecycle, ping, errors, index, signature and opaque redaction",()=>{
  const list=events(a);
  assert.equal(check(a,[{type:"ping"},...list,{type:"ping"}]).ok,true);
  assert.equal(check(a,[{type:"error"}]).code,"PROVIDER_ERROR");
  assert.equal(check(a,list.slice(0,-1)).code,"INCOMPLETE_STREAM");
  assert.equal(check(a,list.filter(e=>e.type!=="message_delta")).code,"LIFECYCLE");
  assert.equal(check(a,list.filter(e=>e.delta?.type!=="signature_delta")).code,"OPAQUE_FIELD_LOST");
  const start=list.find(e=>e.content_block?.type==="redacted_thinking");
  start.index=2;
  assert.equal(check(a,list).code,"BLOCK_ORDER_DRIFT");
  const h=structuredClone(a.history.turn2Request);
  const b=h.messages.find(m=>m.role==="assistant").content;
  b[1].data+="x";
  assert.equal(replay(a,h).code,"SIGNATURE_MUTATED");
  b[1].data=b[1].data.slice(0,-1);
  b[0].thinking+=" ";
  assert.equal(replay(a,h).code,"BLOCK_ORDER_DRIFT");
});
test("Anthropic citations, server tool, empty input and truncated tool JSON",()=>{
  const list=events(a);
  const pos=list.findIndex(e=>e.delta?.type==="text_delta");
  const citation={type:"page_location",start_page_number:1};
  list.splice(pos,0,{type:"content_block_delta", index:2, delta:{type:"citations_delta",citation}});
  list.find(e=>e.content_block?.type==="tool_use").content_block.type="server_tool_use";
  const turn=assembleTurn("anthropic",list.filter(e=>e.delta?.type!=="input_json_delta"));
  assert.deepEqual(turn.content[2].citations,[citation]);
  assert.deepEqual(turn.content[3].input,{});
  list.findLast(e=>e.delta?.type==="input_json_delta").delta.partial_json="{";
  assert.equal(check(a,list).code,"INVALID_TOOL_JSON");
});
const o=SYNTHETIC_FIXTURES["openai-responses"];
test("Responses sequence, terminals, pairing, identity and arguments",()=>{
  for(const terminal of ["failed","incomplete","completed"]) {
    const l=events(o);
    l.at(-1).type="response."+terminal;
    assert.equal(check(o,l).ok,true);
  }
  for(const [mutate,code] of [
    [l=>l[1].sequence_number=0,"SEQUENCE_ORDER"],
    [l=>l[2].item.id+="x","ITEM_IDENTITY"],
    [l=>l[7].item.call_id+="x","ITEM_IDENTITY"],
    [l=>l[4].item_id+="x","ITEM_IDENTITY"],
    [l=>l[4].delta+="x","ARGUMENTS_MISMATCH"],
    [l=>l[9].delta+="x","TEXT_MISMATCH"],
    [l=>l[12].item.content[0].text+="x","TEXT_MISMATCH"],
    [l=>l.splice(2,1),"UNPAIRED_ITEM"],
    [l=>{l[4].delta="{";l[5].delta="";l[6].arguments="{"},"INVALID_TOOL_JSON"],
  ]){
    const l=events(o); mutate(l); assert.equal(check(o,l).code,code);
  }
});
test("Responses preserves identity and adjacency, even around unrelated items",()=>{
  const h=structuredClone(o.history.turn2Request);
  const r=h.input.findIndex(e=>e.type==="reasoning");
  h.input[r].id+="x";
  assert.equal(replay(o,h).code,"BLOCK_ORDER_DRIFT");
  h.input[r].id=h.input[r].id.slice(0,-1);
  h.input.splice(r+1,0,{role:"user",content:"synthetic"});
  assert.equal(replay(o,h).code,"BLOCK_ORDER_DRIFT");
});
for(const profile of ["gemini-rest","gemini-sdk-snake"]){
  const f=SYNTHETIC_FIXTURES[profile];
  const key=profile==="gemini-rest"?"thoughtSignature":"thought_signature";
  test(profile+" signed empty parts, parallel and sequential calls, candidate order",()=>{
    const l=events(f);
    const c=l[2].candidates[0];
    const p=c.content.parts;
    p.push({text:"gap"},{...p[0],[key]:"syn_sig_later"});
    l[2].candidates.push({index:2,content:{role:"model",parts:[{text:"next"}]}});
    const turn=assembleTurn("gemini",l,f);
    assert.deepEqual(turn.candidates.map(c=>c.index),[0,2]);
    assert.equal(turn.candidates[0].content.parts[1].text,"");
    assert.equal(turn.candidates[0].content.parts.at(-1)[key],"syn_sig_later");
    p[1][key]="syn_sig_spare";
    assert.equal(check(f,l).code,"SIGNATURE_PLACEMENT");
    delete p[0][key];
    assert.equal(check(f,l).code,"OPAQUE_FIELD_LOST");
    assert.equal(verifySSE(f.sse,"gemini",{profile:profile==="gemini-rest"?"gemini-sdk-snake":"gemini-rest"}).code,"PROFILE_MISMATCH");
  });
}
test("fixture directory guard and bundled-name confinement",()=>{
  for(const name of readdirSync("fixtures")){
    const text=readFileSync("fixtures/"+name,"utf8");
    assert.match(text,/"synthetic":\s*true/);
    assert.doesNotMatch(text,/sk-ant-|sk-|AIza/);
    if(name.endsWith(".json")) assert.equal(JSON.parse(text).synthetic,true);
  }
  assert.throws(()=>loadBundledHistoryFixture("anthropic","../../bad"),{code:"UNKNOWN_VARIANT"});
});
test("Gemini rejects malformed tool arguments and mismatched field profiles",()=>{
  for(const name of ["gemini-rest","gemini-sdk-snake"]){
    const f=SYNTHETIC_FIXTURES[name];
    const l=events(f);
    const p=l[2].candidates[0].content.parts[0];
    (p.functionCall??p.function_call).args='{"fragment":';
    assert.equal(check(f,l).code,"INVALID_TOOL_JSON");
  }
  const f=SYNTHETIC_FIXTURES["gemini-rest"];
  const h=structuredClone(f.history.turn2Request);
  const p=h.contents[1].parts[2];
  p.function_call=p.functionCall;
  delete p.functionCall;
  assert.equal(verifyHistory(h,"gemini").code,"PROFILE_MISMATCH");
});
test("standalone history without an oracle only reports structural checks",()=>{
  for(const f of Object.values(SYNTHETIC_FIXTURES)){
    const r=verifyHistory(f.history.turn2Request,f);
    assert.equal(r.ok,true);
    assert.equal(r.compared,false);
  }
});
