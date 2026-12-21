import {cacheFile} from "../distribution/distribution-files.js";

const decoder = new TextDecoder("utf-8", {fatal:true});
const prefix = "reorsg-trial/";
const concurrentModuleReads = 8;
// Client modules use static relative imports and re-exports. Runtime fetches are unavailable in the trial frame.
const staticImports = /(^[ \t]*(?:import[ \t]*(?:(?:[\w$*, \t]*\{[^}]*\}|[\w$*, \t]+)[\s]+from[ \t]*)?|export[ \t]+(?:\{[^}]*\}|\*(?:[ \t]+as[ \t]+[\w$]+)?)[\s]+from[ \t]*))(["'])([^"'\r\n]+)\2/gm;
const literalDynamicImports = /(\bimport\s*\(\s*)(["'])([^"'\r\n]+)\2(?=\s*\))/g;

export async function collectTrialModules(roots, readSource, {includeDynamic = false} = {}) {
  const queued = new Set(roots);
  const pending = [...queued];
  const modules = new Map();
  for (let start = 0; start < pending.length;) {
    const batch = pending.slice(start, start + concurrentModuleReads);
    const sources = batch.map(async path => {
      try { return {ok:true, value:await readSource(path)}; }
      catch (error) { return {ok:false, error}; }
    });
    // Rewrite in discovery order so diagnostics and import map order stay stable.
    for (const [index, path] of batch.entries()) {
      const source = await sources[index];
      if (!source.ok) throw source.error;
      const {code, imports} = rewriteTrialImports(path, source.value, {includeDynamic});
      for (const dependency of imports) {
        if (queued.has(dependency)) continue;
        queued.add(dependency);
        pending.push(dependency);
      }
      modules.set(prefix + path, code);
    }
    start += batch.length;
  }
  return [...modules];
}

export function rewriteTrialImports(path, source, {includeDynamic = false} = {}) {
  const imports = new Set();
  const rewrite = (_full, beginning, quote, specifier) => {
    if (!/^\.{1,2}\/[a-zA-Z0-9_./-]+\.js$/.test(specifier))
      throw new Error("Unsupported import in the trial module graph: " + path);
    const root = "https://trial.invalid/";
    const target = new URL(specifier, root + path);
    const dependency = target.pathname.slice(1);
    if (target.origin !== root.slice(0, -1) || !dependency)
      throw new Error("Unsafe relative import in the trial module graph: " + path);
    imports.add(dependency);
    return beginning + quote + prefix + dependency + quote;
  };
  const staticCode = source.replace(staticImports, rewrite);
  const code = includeDynamic ? staticCode.replace(literalDynamicImports, rewrite) : staticCode;
  return {code, imports};
}

export function loadTrialModules(cache, files, scope) {
  return collectTrialModules(["scene/trial-scene-renderer.js", "pkg/reorsg_client.js"], async path =>
    decoder.decode(await cacheFile(cache, files.get(path), scope)), {includeDynamic:true});
}
