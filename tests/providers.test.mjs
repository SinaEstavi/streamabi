import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync, readdirSync} from "node:fs";
import {
  SYNTHETIC_FIXTURES, loadBundledHistoryFixture, verifySSE, verifyHistory,
  assembleTurn, createSSEDecoder, decodeSse, assertChunkInvariant,
} from "../dist/index.js";

const events = f => decodeSse(f.sse).events.map(e=>JSON.parse(e.data));
const wire = frames => ': {"synthetic":true}\n\n'+frames.map(f=>"data: "+JSON.stringify(f)+"\n\n").join("");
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
test("Anthropic server tool results survive assembly and exact replay",()=>{
  const list=events(a);
  const tool=list.find(e=>e.content_block?.type==="tool_use").content_block;
  Object.assign(tool,{type:"server_tool_use",name:"web_search",id:"srvtoolu_synth_1"});
  const deltas=list.filter(e=>e.delta?.type==="input_json_delta");
  deltas[0].delta.partial_json='{"query":';
  deltas[1].delta.partial_json='"synthetic"}';
  const result={type:"web_search_tool_result",tool_use_id:tool.id,content:[
    {type:"web_search_result",url:"https://example.invalid/",title:"Synthetic",encrypted_content:"syn_enc_search"},
  ]};
  list.splice(-2,0,{type:"content_block_start",index:4,content_block:result},{type:"content_block_stop",index:4});
  list.at(-2).delta.stop_reason="end_turn";
  const stream=wire(list);
  const report=verifySSE(stream,a);
  assert.equal(report.code,"PASS");
  assert.doesNotMatch(JSON.stringify(report),/syn_enc_search|example\.invalid/);
  const turn=assembleTurn("anthropic",decodeSse(stream).events);
  assert.deepEqual(turn.content.at(-1),result);
  const history={synthetic:true,messages:[turn]};
  assert.equal(verifyHistory(history,a).code,"PASS");
  assert.equal(verifyHistory(history,"anthropic",{stream}).code,"PASS");
  turn.content.at(-1).content[0].title+="x";
  assert.equal(verifyHistory(history,"anthropic",{stream}).code,"BLOCK_ORDER_DRIFT");
  for(const type of ["code_execution_tool_result","mcp_tool_result","bash_code_execution_tool_result"]){
    result.type=type;
    assert.equal(check(a,list).code,"PASS");
  }
  result.type="unknown_block";
  assert.equal(check(a,list).code,"UNSUPPORTED_BLOCK");
});
test("Anthropic tool JSON must be an object for client and server calls",()=>{
  for(const type of ["tool_use","server_tool_use"]) for(const input of [5,[],"x",null,true]){
    const list=events(a);
    list.find(e=>e.content_block?.type==="tool_use").content_block.type=type;
    const deltas=list.filter(e=>e.delta?.type==="input_json_delta");
    deltas[0].delta.partial_json=JSON.stringify(input);
    deltas[1].delta.partial_json="";
    assert.equal(check(a,list).code,"INVALID_TOOL_JSON");
    list.find(e=>e.content_block?.type===type).content_block.input=input;
    assert.equal(check(a,list.filter(e=>!deltas.includes(e))).code,"INVALID_TOOL_JSON");
    const history=structuredClone(a.history.turn2Request);
    Object.assign(history.messages[1].content.at(-1),{type,input});
    assert.equal(verifyHistory(history,a).code,"INVALID_TOOL_JSON");
  }
});
const o=SYNTHETIC_FIXTURES["openai-responses"];
test("Responses hosted calls preserve output and enforce sequence, pairing and terminal rules",()=>{
  for(const type of ["web_search_call","file_search_call","code_interpreter_call","mcp_call","mcp_list_tools","image_generation_call"]){
    const added={type,id:"tool_synth_1",status:"in_progress"};
    const done={...added,status:"completed"};
    if(type==="web_search_call") done.action={type:"search",query:"synthetic"};
    const list=[
      {type:"response.created",response:{id:"resp_synth_1"}},
      {type:"response.output_item.added",output_index:0,item:added},
      {type:"response."+type+".in_progress",output_index:0,item_id:added.id},
      {type:"response."+type+".completed",output_index:0,item_id:added.id},
      {type:"response.output_item.done",output_index:0,item:done},
      {type:"response.completed",response:{id:"resp_synth_1",output:[done]}},
    ].map((e,sequence_number)=>({...e,sequence_number}));
    const report=check(o,list);
    assert.equal(report.code,"PASS");
    assert.doesNotMatch(JSON.stringify(report),/tool_synth_1|synthetic/);
    assert.deepEqual(assembleTurn(o.provider,list).output,[done]);
    assert.equal(verifyHistory({synthetic:true,input:[done]},o.provider,{stream:wire(list)}).code,"PASS");
    assert.equal(check(o,[...list,{...list[3],sequence_number:6}]).code,"LIFECYCLE");
    assert.equal(check(o,list.filter((_,i)=>i!==4)).code,"UNPAIRED_ITEM");
    assert.equal(check(o,list.slice(0,-1)).code,"INCOMPLETE_STREAM");
    list[3].sequence_number=2;
    assert.equal(check(o,list).code,"SEQUENCE_ORDER");
  }
});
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
  assert.equal(verifyHistory(h,o).code,"BLOCK_ORDER_DRIFT");
});
test("Responses selects the final reasoning/call pair across tool and user boundaries",()=>{
  const [user,rs,fc,,out]=o.history.turn2Request.input;
  const prior=[user,{...rs,id:"rs_synth_prior"},{...fc,id:"fc_synth_prior",call_id:"call_synth_prior"},
    {...out,call_id:"call_synth_prior"}];
  const stream=wire(events(o).filter(e=>e.output_index!==2));
  for(const prefix of [prior,[user,{type:"message",role:"assistant",id:"msg_synth_prior"},user]]){
    const h={synthetic:true,input:[...prefix,rs,fc,out]};
    assert.equal(verifyHistory(h,o).code,"PASS");
    assert.equal(verifyHistory(h,o.provider,{stream}).code,"PASS");
  }
});
test("Gemini preserves code and media in order while checking thought and signature fields",()=>{
  const f=SYNTHETIC_FIXTURES["gemini-rest"];
  const parts=[
    {executableCode:{language:"PYTHON",code:"print(1)"}},
    {codeExecutionResult:{outcome:"OUTCOME_OK",output:"1"}},
    {inlineData:{mimeType:"text/plain",data:"c3ludGhldGlj"}},
    {fileData:{mimeType:"text/plain",fileUri:"gs://synthetic/fixture.txt"},thoughtSignature:"syn_sig_file"},
  ];
  const list=events(f);
  list[0].candidates[0].content.parts.push(...parts);
  const report=check(f,list);
  assert.equal(report.code,"PASS");
  assert.doesNotMatch(JSON.stringify(report),/syn_sig_file|c3ludGhldGlj/);
  const turn=assembleTurn(f.provider,list,f);
  const content=turn.candidates[0].content;
  assert.deepEqual(content.parts.slice(1,5),parts);
  assert.equal(verifyHistory({synthetic:true,contents:[content]},{...f,stream:wire(list)}).code,"PASS");
  parts[0].thought="yes";
  assert.equal(check(f,list).code,"INVALID_SHAPE");
  delete parts[0].thought;
  parts[3].thoughtSignature="";
  assert.equal(check(f,list).code,"OPAQUE_FIELD_LOST");
  parts[3].thought_signature="syn_sig_other";
  assert.equal(check(f,list).code,"PROFILE_MISMATCH");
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
