/** Only the host supplies this prelude. Its closure keeps the native callbacks
 * and pristine intrinsics out of scope of the separately evaluated program. */
export function createGuestSetup(
  names: readonly string[],
  directOnly: readonly string[],
  maxKeyLength: number,
  hidden: readonly string[],
) {
  return `(() => {
    "use strict";
    const __ptcJsonParse = JSON.parse;
    const stringify = JSON.stringify;
    const invoke = globalThis.__ptcCall;
    const print = globalThis.__ptcConsole;
    const write = globalThis.__ptcWrite;
    const read = globalThis.__ptcRead;
    for (const name of ["__ptcCall", "__ptcConsole", "__ptcWrite", "__ptcRead",
        "require", "process", "fetch", "setTimeout", "setInterval", "SharedArrayBuffer", "Atomics"]) {
      delete globalThis[name];
    }

    const plain = Object.prototype;
    const array = Array.prototype;
    const prototype = Object.getPrototypeOf;
    const internalError = InternalError.prototype;
    const hasOwn = Object.hasOwn;
    const ownKeys = Reflect.ownKeys;
    const descriptor = Object.getOwnPropertyDescriptor;
    const define = Object.defineProperty;
    const isArray = Array.isArray;
    const finite = Number.isFinite;
    const create = Object.create;
    const SetType = Set;
    const has = Function.call.bind(Set.prototype.has);
    const add = Function.call.bind(Set.prototype.add);
    const remove = Function.call.bind(Set.prototype.delete);
    const invalid = reason => { throw new TypeError("PTC requires pure JSON data: " + reason); };

    // Copy data properties without invoking an accessor or a user-supplied toJSON.
    function encode(value, strict) {
      const seen = new SetType();
      function visit(v, depth) {
        if (v === null || typeof v === "string" || typeof v === "boolean") return v;
        if (typeof v === "number" && finite(v)) return v;
        if (typeof v !== "object") {
          if (!strict && v === undefined) return undefined;
          invalid(typeof v);
        }
        if (depth > 100) invalid("nesting exceeds 100");
        if (has(seen, v)) invalid("circular reference");
        const list = isArray(v);
        const proto = prototype(v);
        if (list ? proto !== array : proto !== plain && proto !== null) invalid("non-plain object");
        add(seen, v);
        const out = list ? [] : create(null);
        if (list) define(out, "toJSON", { __proto__: null, value: undefined });
        const keys = ownKeys(v);
        if (list && keys.length !== v.length + 1) invalid("sparse array");
        for (let i=0; i<keys.length; i++) {
          const key = keys[i];
          if (list && key === "length") continue;
          if (typeof key !== "string" || key === "__proto__" || key === "constructor" || key === "prototype")
            invalid("unsafe property");
          if (list && key !== "" + i) invalid("array property");
          const d = descriptor(v,key);
          if (!d || !d.enumerable || !hasOwn(d,"value")) invalid("non-data property");
          define(out, key, {__proto__:null,value:visit(d.value,depth+1),enumerable:true});
        }
        remove(seen,v);
        return out;
      }
      return stringify(visit(value,0));
    }

    const tools = create(null);
    const hidden = new SetType(${JSON.stringify(hidden)});
    for (const name of ${JSON.stringify(names)}) {
      define(tools, name, {enumerable:!has(hidden,name), value:(args={}) => {
        if (!args || typeof args !== "object" || isArray(args)) throw new TypeError("Tool arguments must be an object");
        return invoke(name, encode(args, false));
      }});
    }
    for (const name of ${JSON.stringify(directOnly)}) {
      define(tools, name, {enumerable:false, value:() => {
        throw new TypeError(name + " 只能在顶层直接调用，不能在 run_code 内调用。Call it as a top-level tool.");
      }});
    }
    const format = value => {
      if (typeof value === "string") return value;
      if (typeof value === "bigint") return "" + value;
      if (value === undefined) return "undefined";
      try { return stringify(value) ?? "[unprintable]"; } catch { return "[unprintable]"; }
    };
    const log = (...args) => print(args.map(format).join(" "));
    define(globalThis, "tools", {value:Object.freeze(tools)});
    define(globalThis, "console", {value:Object.freeze({log, info:log, warn:log, error:log, debug:log})});
    globalThis.text = log;
    globalThis.image = value => value;
    function keyText(key) {
      if (typeof key !== "string" || !key.length || key.length > ${maxKeyLength})
        throw new TypeError("PTC key must be a string of 1..${maxKeyLength} characters");
      return stringify(key);
    }
    globalThis.store = (key,value,desc) => {
      if (desc !== undefined && typeof desc !== "string") throw new TypeError("store description must be a string");
      write(keyText(key), encode(value, true), stringify(desc));
    };
    globalThis.load = key => read(keyText(key));
    return {decode: json => __ptcJsonParse(json), encode: value => encode(value, false),
      describe: error => {
        try {
          const msg = typeof error?.message === "string" ? error.message : String(error);
          if (msg === "out of memory" && prototype(error) === internalError) return undefined;
          return msg + (typeof error?.stack === "string" ? "\\n" + error.stack : "");
        } catch { return "Guest exception"; }
      }};
  })()`;
}
