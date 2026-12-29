import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { prepareInkKeyboard } from "../dist/ink/terminal-negotiation.js";

function terminal(answer?: (input: PassThrough) => void) {
  const raw: boolean[] = [];
  const queries: string[] = [];
  const input = new PassThrough() as PassThrough & NodeJS.ReadStream;
  Object.assign(input, { isTTY: true, isRaw: false, setRawMode(value: boolean) {
    raw.push(value); this.isRaw = value; return this;
  } });
  const output = new Writable({
    write(chunk, _, done) {
      queries.push(String(chunk));
      answer?.(input);
      done();
    },
  }) as Writable & NodeJS.WriteStream;
  Object.assign(output, { isTTY: true });
  return { input, output, raw, queries };
}

test("detection consumes a split keyboard reply and returns UTF-8 keystrokes to the next reader exactly once", async () => {
  const user = Buffer.from("修复并发问题\r");
  const term = terminal(stdin => {
    stdin.write(user.subarray(0, 2));
    setImmediate(() => {
      stdin.write(user.subarray(2));
      stdin.write("\x1b[?");
      setImmediate(() => stdin.write("1u第二次输入\r"));
    });
  });
  const keyboard = await prepareInkKeyboard(term.input, term.output, 1000);
  assert.equal(keyboard.mode, "enabled");
  assert.equal(term.input.isRaw, true);
  keyboard.restore();
  assert.deepEqual(term.queries, ["\x1b[?u"]);
  assert.deepEqual(term.raw, [true, false]);
  assert.equal(term.input.listenerCount("readable"), 0);
  assert.equal(term.input.listenerCount("data"), 0);
  assert.equal(term.input.read().toString(), "修复并发问题\r第二次输入\r");
  assert.equal(term.input.read(), null);
});

test("a silent terminal retains both identical submissions and ordinary bracket text, without a later replay", async () => {
  const keys = "run tool\rrun tool\r[?0u";
  const { input, output, raw } = terminal(stdin => stdin.write(keys));
  const handoff = await prepareInkKeyboard(input, output, 10);
  assert.equal(handoff.mode, "disabled");
  assert.equal(input.isRaw, true);
  handoff.restore();
  handoff.restore();
  assert.equal(input.read().toString(), keys);
  assert.deepEqual(raw, [true, false]);
  assert.equal(input.read(), null);
  assert.equal(input.listenerCount("readable"), 0);
});

test("pipes and an input stream already being consumed are never probed or paused", async () => {
  const { input, output, queries, raw } = terminal();
  Object.assign(input, { isTTY: false });
  assert.equal((await prepareInkKeyboard(input, output)).mode, "disabled");
  Object.assign(input, { isTTY: true });
  const ignored = () => {};
  input.on("data", ignored);
  assert.equal((await prepareInkKeyboard(input, output)).mode, "disabled");
  assert.deepEqual(queries, []);
  assert.deepEqual(raw, []);
  assert.equal(input.listenerCount("data"), 1);
  input.off("data", ignored);
});

test("early Ctrl-C, pasted text and a preexisting raw mode survive the handoff", async () => {
  const payload = "\x03" + "a".repeat(90000);
  const { input, output, raw } = terminal(stdin => stdin.write(payload));
  Object.assign(input, { isRaw: true });
  const handoff = await prepareInkKeyboard(input, output, 1000);
  assert.equal(handoff.mode, "disabled");
  handoff.restore();
  const chunks: Buffer[] = [];
  for (let part = input.read(); part !== null; part = input.read()) chunks.push(part);
  const bytes = Buffer.concat(chunks);
  assert.equal(bytes.length, payload.length);
  assert.ok(bytes.equals(Buffer.from(payload)));
  assert.deepEqual(raw, []);
  assert.equal(input.read(), null);
});
