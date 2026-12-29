import { parentPort, workerData } from "node:worker_threads";
import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import { DefaultIntrinsics, Scope, newQuickJSWASMModuleFromVariant, type QuickJSWASMModule } from "quickjs-emscripten-core";

export interface EvalInput {
  readonly input: unknown;
  readonly mode: "original" | "frozen" | "check-mutation";
}
export type EvalOutput = { value: string | boolean | number }
  | { changed: true }
  | { error: "invalid-response" | "runtime-error" | "execution-timeout" };

// This closure lives in QuickJS. Capture the original object identities and
// intrinsics before the answer loads. Never traverse a replacement object or
// read a property installed by the answer, even if it exposes a hostile getter.
const captureInput = `(root => {
  const names = Object.getOwnPropertyNames, symbols = Object.getOwnPropertySymbols;
  const describe = Object.getOwnPropertyDescriptor, has = Object.hasOwn;
  const prototype = Object.getPrototypeOf, extensible = Object.isExtensible;
  const entries = [];
  function capture(object) {
    if (!object || typeof object !== 'object') return;
    const keys = names(object);
    const fields = keys.map(key => describe(object, key));
    entries.push({ object, keys, fields, proto: prototype(object), open: extensible(object) });
    fields.forEach(field => capture(field.value));
  }
  capture(root);
  return () => {
    for (let i=0; i<entries.length; i++) {
      const saved = entries[i], object = saved.object, keys = names(object);
      if (keys.length !== saved.keys.length || symbols(object).length ||
          prototype(object) !== saved.proto || extensible(object) !== saved.open) return false;
      for (let j=0; j<keys.length; j++) {
        if (keys[j] !== saved.keys[j]) return false;
        const field = describe(object, keys[j]), old = saved.fields[j];
        if (!field || !has(field, 'value') || field.value !== old.value ||
            field.enumerable !== old.enumerable || field.writable !== old.writable ||
            field.configurable !== old.configurable) return false;
      }
    }
    return true;
  };
})`;

// The worker gets only inputs, never expected values or provider configuration.
// Give each observation an independent heap. No host callbacks, module loader,
// filesystem, process, timers, network or JavaScript proxy bridge are installed.
function execute(module: QuickJSWASMModule, source: string, item: EvalInput): EvalOutput {
  let interrupted = false;
  try {
    return Scope.withScope<EvalOutput>(scope => {
      const runtime = scope.manage(module.newRuntime());
      runtime.setMemoryLimit(4 * 1024 * 1024);
      runtime.setMaxStackSize(256 * 1024);
      const deadline = performance.now() + 75;
      runtime.setInterruptHandler(() => {
        interrupted ||= performance.now() >= deadline;
        return interrupted;
      });
      const vm = scope.manage(runtime.newContext({
        intrinsics: { ...DefaultIntrinsics, Date: false, Promise: false, Proxy: false, TypedArrays: false },
      }));
      // Construct arguments before loading the answer so that user code
      // cannot replace Object.freeze, inspect other inputs or change the harness.
      const argument = JSON.stringify(item.input);
      const setup = item.mode === "frozen"
        ? "(function lock(x){if(x && typeof x==='object'){Object.values(x).forEach(lock);Object.freeze(x)}return x})(" + argument + ")"
        : "(" + argument + ")";
      // QuickJS needs its evaluator to compile a script. Remove the guest
      // globals separately instead of disabling that compiler.
      const input = scope.manage(vm.evalCode("delete globalThis.eval; delete globalThis.Function;" + setup, "input.js", { type: "global" }));
      if (input.error) return { error: "runtime-error" };
      const capture = item.mode === "check-mutation"
        ? scope.manage(vm.evalCode(captureInput, "guard.js", { type: "global" })) : undefined;
      if (capture?.error) return { error: "runtime-error" };
      const verify = capture ? scope.manage(vm.callFunction(capture.value, vm.undefined, input.value)) : undefined;
      if (verify?.error) return { error: "runtime-error" };
      const solution = scope.manage(vm.evalCode('"use strict";\n' + source + "\n;solve;", "answer.js", { type: "global" }));
      if (interrupted) return { error: "execution-timeout" };
      if (solution.error || vm.typeof(solution.value) !== "function") return { error: "invalid-response" };
      const result = scope.manage(vm.callFunction(solution.value, vm.undefined, input.value));
      if (interrupted) return { error: "execution-timeout" };
      if (result.error) return { error: "runtime-error" };
      if (verify) {
        const checked = scope.manage(vm.callFunction(verify.value, vm.undefined));
        if (interrupted) return { error: "execution-timeout" };
        if (checked.error || !vm.eq(checked.value, vm.true)) return { changed: true };
      }
      // Read only primitive handles. Never dump objects, promises or thrown
      // values, which may contain getters or custom serialization hooks.
      const value = result.value;
      switch (vm.typeof(value)) {
        case "number": return { value: vm.getNumber(value) };
        case "boolean": return { value: vm.eq(value, vm.true) };
        case "string": {
          const text = vm.getString(value);
          if (text.length <= 512 && vm.eq(value, scope.manage(vm.newString(text)))) return { value: text };
          break;
        }
      }
      return { error: "runtime-error" };
    });
  } catch {
    return { error: interrupted ? "execution-timeout" : "runtime-error" };
  }
}

if (parentPort) {
  const module = await newQuickJSWASMModuleFromVariant(variant);
  const { source, inputs } = workerData as { source: string; inputs: EvalInput[] };
  parentPort.postMessage("ready");
  const outputs: EvalOutput[] = [];
  for (const input of inputs) {
    const value = execute(module, source, input);
    outputs.push(value);
    if ("error" in value && value.error !== "runtime-error") break;
  }
  parentPort.postMessage(outputs);
}
