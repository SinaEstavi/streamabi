import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {SYNTHETIC_FIXTURES, VERSION} from "../dist/index.js";

const cli=(args,input="",flags=[])=>spawnSync(process.execPath,[...flags,"dist/cli.js",...args],{
  input,encoding:"utf8",timeout:10000,
});
const canary="CANARY_DO_NOT_ECHO_82367";
const secret = "sk-ant-"+canary;
const historyCases=[
  ["valid","PASS"],["drop-sig","OPAQUE_FIELD_LOST"],
  ["alter-sig","SIGNATURE_MUTATED"],["reorder-blocks","BLOCK_ORDER_DRIFT"],
];
function run(args,input,status,code) {
  for(const json of [false,true]){
    const r=cli(json ? [...args,"--json"] : args,input);
    assert.equal(r.status,status);
    const output = r.stdout+r.stderr;
    assert.doesNotMatch(output,/CANARY_DO_NOT_ECHO|sk-ant-|syn_sig_|syn_enc_|lookup_weather|forecast|London|می‌خواهم|🦊|at file:/);
    if(json) assert.equal(JSON.parse(output).code,code);
    else assert.ok(output.includes(code));
  }
}
test("usage, IO, invalid file JSON, bad option and impossible exhaustive never echo values",()=>{
  run(["verify-sse",secret,"--provider","generic"],"",2,"IO_ERROR");
  run(["verify-history","-","--provider","anthropic"],secret,2,"INVALID_JSON");
  run(["fuzz","-","--provider",secret],secret,2,"USAGE");
  run(["fuzz","-","--provider","generic","--decoder","./"+secret+".js"],secret,2,"USAGE");
  run(["fuzz","--fixture",secret,"--provider","anthropic"],"",2,"USAGE");
  run(["fuzz","-","--provider","generic","--mode","exhaustive"],secret,2,"EXHAUSTIVE_TOO_LARGE");
  run(["fuzz","-","--provider","generic","--max-cases","1e2"],secret,2,"USAGE");
  run(["--"+secret],"",2,"USAGE");
});
test("payload and signature canaries on success, malformed wire, UTF-8, lifecycle and cap errors",()=>{
  const args=["verify-sse","-","--provider","generic"];
  run(args,'data: "' + secret + '"\n\n',0,"PASS");
  run(args,"data: "+secret+"\n\n",2,"INVALID_JSON");
  run([...args,"--strict-utf8"],Buffer.concat([Buffer.from(secret),Buffer.of(255)]),1,"INVALID_UTF8");
  run(args,secret+"a".repeat(1048576),2,"MAX_EVENT_BYTES");
  run(["verify-sse","-","--provider","anthropic"],'data: {"type":"'+secret+'"}\n\n',1,"UNKNOWN_EVENT");
  const a=SYNTHETIC_FIXTURES.anthropic;
  const truncated = a.sse.split("\n").map(line=>{
    if (!line.includes("partial_json")) return line;
    const e = JSON.parse(line.slice(6));
    e.delta.partial_json = "{" + secret;
    return "data: "+JSON.stringify(e);
  }).join("\n");
  run(["verify-sse","-","--provider","anthropic"],truncated,1,"INVALID_TOOL_JSON");
  const shown=cli([...args,"--show-payload","--json"],'data: "' + secret + '"\n\n');
  assert.ok(shown.stdout.includes(canary));
});
test("history failures and chunk counterexamples never leak on either channel",()=>{
  const args=["verify-history","-","--provider","anthropic","--stream","fixtures/anthropic-valid.sse"];
  for(const [variant,code] of historyCases){
    const h=JSON.parse(readFileSync("fixtures/anthropic-history-"+variant+".json"));
    h.canary=secret;
    if(variant==="alter-sig")h.turn2Request.messages[1].content[0].signature=secret;
    run(args,JSON.stringify(h),variant==="valid"?0:1,code);
  }
  run(["fuzz","-","--provider","generic","--mode","mid-utf8","--decoder","buggy"],
    'data: "'+secret+'🦊"\n\n',1,"CHUNK_MISMATCH");
});
test("CLI distinguishes a decoder throw from a malformed baseline",()=>{
  const args=["fuzz","-","--provider","generic","--mode","single"];
  run(args,"data: "+secret+"\n\n",2,"INVALID_JSON");
  // A colonless data field is six bytes with the blank line. This hits
  // maxEvents before maxFuzzInputBytes and raises inside the reference push.
  run(args,":"+secret+"\n"+"data\n\n".repeat(10001),1,"DECODER_THROW");
});
for(const name of ["openai-responses","gemini-rest","gemini-sdk-snake"]){
  test(name+" Turn-3 history checks the last turn standalone and with --stream",()=>{
    const f=SYNTHETIC_FIXTURES[name];
    const args=["verify-history","-","--provider",f.provider];
    if(f.profile) args.push("--profile",f.profile);
    for(const [variant,code] of historyCases){
      const h=JSON.parse(readFileSync("fixtures/"+name+"-history-"+variant+".json")).turn2Request;
      if(h.input) h.input.splice(1,0,
        {type:"reasoning",id:"rs_synth_prior",encrypted_content:"syn_enc_prior"},
        {type:"function_call",id:"fc_synth_prior",call_id:"call_synth_prior",name:"prior",arguments:"{}"},
        {type:"function_call_output",call_id:"call_synth_prior",output:"ok"});
      else h.contents.unshift({role:"user",parts:[{text:"synthetic"}]},{role:"model",parts:[{text:"prior"}]});
      const input=JSON.stringify({synthetic:true,...h});
      if(variant==="valid") run(args,input,0,"PASS");
      run([...args,"--stream","fixtures/"+name+"-valid.sse"],input,variant==="valid"?0:1,code);
    }
  });
}
test("12-byte exhaustive CLI runs all partitions with the default case limit",()=>{
  const result=cli(["fuzz","-","--provider","generic","--mode","exhaustive","--json"],"data: 1234\n\n");
  assert.equal(result.status,0);
  assert.equal(JSON.parse(result.stdout).cases,2048);
});
test("bundled profiles, help, version and stdin EOF modes",()=>{
  for(const [name,f] of Object.entries(SYNTHETIC_FIXTURES)){
    const r=cli(["fuzz","--fixture",name,"--provider",f.provider,"--mode","sampled","--seed","7","--json"]);
    assert.equal(r.status,0);
    assert.equal(JSON.parse(r.stdout).seed,7);
  }
  assert.match(cli(["--help"]).stdout,/verify-history/);
  assert.equal(JSON.parse(cli(["--help","--json"]).stdout).version,VERSION);
  assert.equal(cli(["--version"]).stdout.trim(),VERSION);
  for(const loose of [true,false]){
    const r=cli(["verify-sse","-","--provider","generic","--json",...(loose?["--lenient-eof"]:[])],"data: 1");
    const v=JSON.parse(r.stdout);
    assert.equal(v.eofMode,loose?"lenient":"strict");
    assert.equal(v.trailingDiscarded,!loose);
  }
});
test("offline permission demo matches README verbatim",()=>{
  const result=cli(["demo"],"",["--permission","--allow-fs-read=./dist"]);
  assert.equal(result.status,0);
  assert.ok(readFileSync("README.md","utf8").includes(result.stdout.trim()));
  const data=JSON.parse(cli(["demo","--json"]).stdout);
  assert.equal(data.ok,true);
  assert.equal(data.reference.oracleChecked,true);
  assert.equal(data.utf8.counterexample.offsets.length,1);
  assert.equal(data.crlf.counterexample.offsets.length,1);
  assert.equal(data.history.code,"OPAQUE_FIELD_LOST");
});
test("offline npm pack + clean consumer + executable + discovery files",t=>{
  const dir=mkdtempSync(join(tmpdir(),"streamabi-consumer-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const npm = (args,cwd)=> {
    const r=spawnSync("npm",[...args,"--offline","--ignore-scripts","--no-audit","--no-fund","--cache",join(dir,"cache")],
      {cwd,encoding:"utf8",timeout:30000});
    assert.equal(r.status,0,r.stderr);
    return r.stdout;
  };
  const [packed]=JSON.parse(npm(["pack","--json","--pack-destination",dir],process.cwd()));
  for(const path of ["README.md","CITATION.cff","SKILL.md","agents.json","CHANGELOG.md","llms.txt",
    "docs/public-facts-sheet.md","docs/claims.md","dist/index.d.ts","dist/cli.js","fixtures/anthropic-valid.sse"]) {
    assert.ok(packed.files.some(f=>f.path===path),path);
  }
  writeFileSync(join(dir,"package.json"),'{"private":true,"type":"module"}');
  npm(["install",resolve(dir,packed.filename)],dir);
  const consumer=spawnSync(process.execPath,["--input-type=module","-e",`
    import * as api from "streamabi";
    import assert from "node:assert/strict";
    const f=api.SYNTHETIC_FIXTURES.anthropic;
    assert.ok(api.verifySSE(f.sse,f.provider).ok);
    assert.ok(api.verifyHistory(f.history,f.provider,{stream:f.sse}).ok);
    await api.assertChunkInvariant(f.sse,api.createSSEDecoder,{mode:"1byte",provider:f.provider});
  `],{cwd:dir,encoding:"utf8"});
  assert.equal(consumer.status,0,consumer.stderr);
  assert.equal(spawnSync(join(dir,"node_modules/.bin/streamabi"),["demo"],{cwd:dir}).status,0);
  const pkg=JSON.parse(readFileSync(join(dir,"node_modules/streamabi/package.json")));
  assert.deepEqual(pkg.dependencies,{});
  assert.equal(pkg.version,VERSION);
});
