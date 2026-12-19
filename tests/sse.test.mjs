import test from "node:test";
import assert from "node:assert/strict";
import {createSSEDecoder, decodeSse, verifySSE} from "../dist/index.js";

const m = (data, meta) => ({event:"message", data, ...meta});
const cases = [
  ["initial BOM once", "\uFEFFdata: a\n\n\uFEFFdata: b\n\n", [m("a")]],
  ["double BOM", "\uFEFF\uFEFFdata: a\n\n", []],
  ["BOM in data", "data:\uFEFFx\n\n", [m("\uFEFFx")]],
  ["lone CR", "data:a\rdata:b\r\r", [m("a\nb")]],
  ["split CRLF", "data: a\r\ndata: b\r\n\r\n", [m("a\nb")]],
  ["mixed terminators", "data:a\r\ndata:b\rdata:c\n\r", [m("a\nb\nc")]],
  ["2/3/4-byte UTF-8", "data:می‌خواهم € 🦊\n\n", [m("می‌خواهم € 🦊")]],
  ["comments and unknown", ":ping\ndata:x\nunknown\nxx:y\n:\n\n", [m("x")]],
  ["one leading space only", "data:  x:y \ndata:\tz\n\n", [m(" x:y \n\tz")]],
  ["no colon", "data\n\n", [m("")]],
  ["empty field", "data:\n\n", [m("")]],
  ["empty events", "\n\n", []],
  ["event reset after dispatch", "event: abc\ndata:x\n\ndata:y\n\n", [m("x",{event:"abc"}),m("y")]],
  ["event reset even without data", "event: abc\n\ndata:x\n\n", [m("x")]],
  ["id NUL and persistence", "id: x\ndata:a\n\nid:b\0z\ndata:b\n\nid\ndata:c\n\n", [m("a",{id:"x"}),m("b",{id:"x"}),m("c",{id:""})]],
  ["retry ASCII only", "retry:１２\nretry:+4\ndata:a\n\nretry: 003\nretry: 2a\ndata:b\n\n", [m("a"),m("b",{retry:3})]],
];
for (const [name, wire, expected] of cases) {
  test(name + " at every split and bytewise", () => {
    const b = Buffer.from(wire);
    for(let i=0; i<=b.length; i++){
      const result = decodeSse([b.subarray(0,i), Buffer.alloc(0), b.subarray(i)]);
      assert.deepEqual(result.events, expected);
      assert.equal(result.inputBytes, b.length);
      assert.equal(result.eventCount, expected.length);
      assert.equal(result.trailingDiscarded, false);
    }
    assert.deepEqual(decodeSse([...b].map(x => Uint8Array.of(x))).events,expected);
  });
}
test("strict discard vs explicit lenient EOF", () => {
  for(const end of ["","\r","\n","\r\n"]) {
    const input = "data: 0\n\ndata: 1"+end;
    assert.deepEqual(decodeSse(input).events,[m("0")]);
    const strict = verifySSE(input, "generic");
    assert.equal(strict.eofMode, "strict");
    assert.equal(strict.trailingDiscarded, true);
    const loose = verifySSE(input, "generic", {strictEof:false});
    assert.equal(loose.eofMode, "lenient");
    assert.equal(loose.eventCount,2);
    assert.equal(loose.trailingDiscarded,false);
  }
  assert.equal(decodeSse("data:\n").trailingDiscarded,true);
});
test("UTF-8 replacement vs fatal flush and closed decoder", () => {
  const bytes = Buffer.concat([Buffer.from("data:"),Buffer.of(0xe2,0x82)]);
  assert.deepEqual(decodeSse(bytes,{strictEof:false}).events,[m("�")]);
  assert.throws(()=>decodeSse(bytes,{strictUtf8:true}),{code:"INVALID_UTF8"});
  const d = createSSEDecoder();
  d.end();
  assert.throws(()=>d.push(bytes),{code:"DECODER_CLOSED"});
  assert.throws(()=>d.end(),{code:"DECODER_CLOSED"});
});
test("caps checked across chunks", () => {
  const b = Buffer.from("data:42\n\n");
  assert.throws(()=>decodeSse([b,b],{maxEvents:1}),{code:"MAX_EVENTS"});
  assert.throws(()=>decodeSse([b,b],{maxVerifyInputBytes:10}),{code:"INPUT_TOO_LARGE"});
  assert.throws(()=>decodeSse([b.subarray(0,5),b.subarray(5)],{maxEventBytes:6}),{code:"MAX_EVENT_BYTES"});
  assert.throws(()=>decodeSse("",{maxEvents:10001}),{code:"INVALID_LIMIT"});
  assert.throws(()=>decodeSse(new Uint8Array(4194305)),{code:"INPUT_TOO_LARGE"});
});
test("generic requires JSON per dispatched event", () => {
  assert.equal(verifySSE("data: false\n\ndata: null\n\n","generic").ok,true);
  assert.equal(verifySSE("data: [DONE]\n\n","generic").code,"INVALID_JSON");
});
test("event byte limits include CRLF even across pushes",()=>{
  const input=Buffer.from("data:x\r\n\r\n");
  for(let i=0;i<=input.length;i++){
    const chunks=[input.subarray(0,i),input.subarray(i)];
    assert.throws(()=>decodeSse(chunks,{maxEventBytes:input.length-1}),{code:"MAX_EVENT_BYTES"});
    assert.equal(decodeSse(chunks,{maxEventBytes:input.length}).eventCount,1);
  }
});
