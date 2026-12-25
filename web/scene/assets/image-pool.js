// One pool belongs to a Scene View's asset resolver. Keys include verified
// content and dictionary generation; each asset retains its own geometry.
export class SceneImagePool {
  #entries = new Map();
  #ownedSequence = 0;

  constructor(renderer) { this.renderer = renderer; }

  acquireReady(key) {
    const entry = this.#entries.get(key);
    if (!entry?.resource) return null;
    entry.references++;
    return this.#lease(key, entry, entry.resource.image);
  }

  async acquire(key, create) {
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = {references:0};
      this.#entries.set(key, entry);
      entry.pending = Promise.resolve().then(create).then(resource => {
        entry.resource = resource;
        return resource.image;
      }, error => {
        if (this.#entries.get(key) === entry) this.#entries.delete(key);
        throw error;
      });
    }
    entry.references++;
    try {
      const image = await entry.pending;
      return this.#lease(key, entry, image);
    } catch (error) {
      this.#release(key, entry);
      throw error;
    }
  }

  #lease(key, entry, image) {
    let released = false;
    return {key, image, retain:() => {
      if (released) throw new Error("Image lease has already been released");
      entry.references++;
      return this.#lease(key, entry, image);
    }, release:() => {
      if (released) return;
      released = true;
      this.#release(key, entry);
    }};
  }

  #release(key, entry) {
    if (--entry.references !== 0) return;
    if (this.#entries.get(key) === entry) this.#entries.delete(key);
    const resource = entry.resource;
    if (!resource) return;
    try { this.releaseImage(resource.image); }
    finally { resource.dispose?.(); }
  }

  own(image) {
    const key = `owned:${++this.#ownedSequence}`;
    return this.#lease(key, {references:1, resource:{image}}, image);
  }

  releaseImage(image) {
    try { this.renderer.release(image); }
    finally { image.close?.(); }
  }
}

export function sceneImagePool(view, assets) {
  const pools = view.sceneImagePools ??= new WeakMap();
  let pool = pools.get(assets);
  if (!pool) {
    pool = new SceneImagePool(view.renderer);
    pools.set(assets, pool);
  }
  return pool;
}
