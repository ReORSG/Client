import assert from "node:assert/strict";

export function dictionaryFixture(...sources) {
  const entries = sources.map(source => typeof source === "string" ? [source,null] : source);
  const directories = [...new Set(entries.map(([path]) => "./assets" + (path.includes("/") ? "/"+path.slice(0,path.lastIndexOf("/")) : "")))].sort();
  const files = {}, hash_groups = {};
  for (const [path,hash] of entries) {
    const name = path.split("/").at(-1);
    const directory = "./assets" + (path.includes("/") ? "/"+path.slice(0,path.lastIndexOf("/")) : "");
    const index = directories.indexOf(directory);
    (files[name] ??= []).push(index);
    if (hash) ((hash_groups[name] ??= {})[hash] ??= []).push(index);
  }
  for (const candidates of Object.values(files)) candidates.sort((a,b) => a-b);
  for (const groups of Object.values(hash_groups)) for (const candidates of Object.values(groups)) candidates.sort((a,b) => a-b);
  return JSON.stringify({directories,files,hash_groups});
}
export const emptyDictionary = dictionaryFixture();

// In-memory browser boundaries, with atomic transaction commit and injectable OPFS failures.
export function browser() {
  const records=new Map([["asset-writer-store-uninitialized", true]]);
  const files=new Map(),held=new Set(),failures=new Set(),removed=[];
  const directories = new Set();
  const writes = [];
  const readbacks = new Map();
  const beforeWrites = new Map();
  const abortFailures = new Set();
  const movePaths = new Set();
  const refusedMoves = new Set();
  const notFound=()=>Object.assign(new Error("missing"),{name:"NotFoundError"});
  const directory=(prefix="")=>({kind:"directory", prefix,
    async getDirectoryHandle(name,{create=false}={}) {
      const path=prefix+name+"/";
      if (!create && !directories.has(path) && ![...files.keys()].some(key => key.startsWith(path))) throw notFound();
      if (create) directories.add(path);
      return directory(path);
    },
    async *entries(){
      const names=new Set([...files.keys(), ...directories].filter(key=>key !== prefix && key.startsWith(prefix)).map(key=>key.slice(prefix.length).split('/')[0]));
      for(const name of names){const path=prefix+name;
        yield [name,files.has(path)?await this.getFileHandle(name):directory(path+"/")];}
    },
    async getFileHandle(name,{create=false}={}) {
      const path=prefix+name;if(!create&&!files.has(path))throw notFound();
      return {kind:"file",async getFile(){
        if(!files.has(path))throw notFound();
        const readback = readbacks.get(path);
        const value = (typeof readback === "function" ? readback() : readback) ?? files.get(path);
        return value instanceof Blob ? value : new Blob([value]);
      },
        ...(movePaths.has(path) ? {async move(target, filename) {
          if (refusedMoves.has(path)) throw new Error("synthetic unsupported move");
          if (!files.has(path)) throw notFound();
          files.set(target.prefix + filename, files.get(path));
          files.delete(path);
        }} : {}),
        async createWritable() {
          let staged;
          return {
            async write(value) { beforeWrites.get(path)?.(); staged = value; },
            async close() {
              if (failures.has(path)) throw new Error("synthetic write failure");
              files.set(path, staged);
              writes.push(path);
            },
            async abort() {
              if (abortFailures.has(path)) throw new Error("synthetic abort failure");
            },
          };
        }};
    },
    async removeEntry(name, {recursive = false} = {}) {
      const path = prefix + name;
      if (failures.has(path)) throw new Error("synthetic delete failure");
      const matches = [...files.keys()].filter(key => key === path || (recursive && key.startsWith(path + "/")));
      const child = path + "/";
      if (directories.has(child) && !recursive && [...files.keys(), ...directories].some(key => key !== child && key.startsWith(child)))
        throw Object.assign(new Error("directory is not empty"), {name:"InvalidModificationError"});
      if (!matches.length && !directories.has(child)) throw notFound();
      for (const key of matches) files.delete(key);
      for (const key of directories)
        if (key === child || (recursive && key.startsWith(child))) directories.delete(key);
      removed.push(path);
    }
  });
  const imports = new Map(["asset_import_jobs", "asset_import_items", "asset_import_batches",
    "asset_verification", "asset_repair_operations"]
    .map(name => [name, new Map()]));
  const db={version:9,close(){},transaction(_name,mode){
    const writes = [];
    const drafts = new Map();
    let aborted = false;
    const read = value => {
      const request = {};
      queueMicrotask(() => {
        request.result = structuredClone(value);
        request.onsuccess?.();
      });
      return request;
    };
    const tx={abort(){aborted=true;setImmediate(()=>tx.onabort?.());},objectStore(name){
      const original = imports.get(name) ?? records;
      if (!drafts.has(original)) drafts.set(original, new Map(original));
      const store = drafts.get(original);
      return {
        get: key => read(store.get(key)),
        getAll: () => read([...store.values()]),
        put(value,key){
          assert.equal(mode,"readwrite");
          if (failures.has(name + ":" + key)) throw new Error("synthetic IndexedDB write failure");
          const copy = structuredClone(value);
          store.set(key, copy);
          writes.push(() => original.set(key, copy));
        },
        delete(key){assert.equal(mode,"readwrite");store.delete(key);writes.push(() => original.delete(key));},
        add(value, key) {
          if (store.has(key) ||
              (name === "asset_import_items" && this.index().contains(value.job_id, value.source_index)) ||
              (name === "asset_import_batches" && [...store.values()].some(batch => batch.job_id === value.job_id))) {
            tx.abort();
            return;
          }
          this.put(value, key);
        },
        index(indexName) {
          if (indexName === "status")
            return {getAll: status => read([...store.values()].filter(job => job.status === status))};
          if (indexName === "state")
            return {getAll: status => read([...store.values()].filter(item => item.state === status))};
          if (indexName === "job_state")
            return {count: ([job, state]) => read([...store.values()].filter(item => item.job_id === job && item.state === state).length)};
          if (indexName === "job")
            return {
              getAll: job => read([...store.values()].filter(item => item.job_id === job)),
              openCursor(job) {
                const items = [...store.values()].filter(item => item.job_id === job).values();
                const request = {};
                const advance = () => queueMicrotask(() => {
                  const {done, value} = items.next();
                  request.result = done ? null : {value:structuredClone(value), continue:advance};
                  request.onsuccess?.();
                });
                advance();
                return request;
              },
            };
          if (indexName === "operation")
            return {getAll: operation => read([...store.values()].filter(plan => plan.operation_id === operation))};
          const find = (job, source) => [...store.values()].find(item => item.job_id === job && item.source_index === source);
          return {contains:find, getKey:([job, source]) => read(find(job, source)?.import_id)};
        },
      };
    }};
    setImmediate(()=>{if(!aborted){for(const write of writes) write();tx.oncomplete?.();}});return tx;
  }};
  const navigatorDescriptor=Object.getOwnPropertyDescriptor(globalThis,"navigator"),idbDescriptor=Object.getOwnPropertyDescriptor(globalThis,"indexedDB");
  Object.defineProperty(globalThis,"navigator",{configurable:true,value:{storage:{async getDirectory(){return directory();}},locks:{
    async request(name,_options,work){if(held.has(name))return work(null);held.add(name);try{return await work({name});}finally{held.delete(name);}}
  }}});
  Object.defineProperty(globalThis,"indexedDB",{configurable:true,value:{open(){const request={};queueMicrotask(()=>{request.result=db;request.onsuccess();});return request;}}});
  return {records,imports,files,held,failures,abortFailures,movePaths,refusedMoves,removed,writes,readbacks,beforeWrites,restore(){
    if(navigatorDescriptor)Object.defineProperty(globalThis,"navigator",navigatorDescriptor);else delete globalThis.navigator;
    if(idbDescriptor)Object.defineProperty(globalThis,"indexedDB",idbDescriptor);else delete globalThis.indexedDB;
  }};
}
