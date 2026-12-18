import {tr} from "./i18n.ts";
import { digest, fresh, success, type Bytes, type Request } from "./dav.ts";
import { parallel } from "./pool.ts";

export const MAX_FILE = 16 * 1024 * 1024;
export class MissingBlock extends Error {}
export const SPLIT_AT = 256 * 1024;
const OBJECT_SIZE = 1024 * 1024;
const MIN_BLOCK = 4096;
const MAX_BLOCK = 16384;
type Part = [object: number, start: number, length: number];
export type Layout = { objects: string[]; parts: Part[] };
export type Prior = { bytes: Bytes; layout: Layout };

import {blockName} from "./objects.ts";
export {blockName};

// Gear hash only chooses boundaries. File and object identities use SHA-256.
const gear = new Uint32Array(256);
let seed = 0x31415926;
for (let i=0; i<256; i++) {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  gear[i] = seed;
}
function* ranges(data: Bytes) {
  for (let start = 0; start < data.length;) {
    const stop = Math.min(start + MAX_BLOCK, data.length);
    let end = Math.min(start + MIN_BLOCK,stop);
    let h = 0;
    while (end < stop) {
      h = ((h << 1) + gear[data[end++]!]!) >>> 0;
      if ((h & (MIN_BLOCK-1)) === 0) break;
    }
    yield data.subarray(start,end);
    start = end;
  }
}

// Blocks refer directly to immutable objects. No reconstruction via a chain of patches.
export async function split(data: Bytes, previous: Prior | undefined, uploads: Map<string,Bytes>) {
  if (data.length > MAX_FILE) throw Error("Attachment exceeds 16 MiB");
  const known = new Map<string,{id:string;start:number}>();
  if (previous) {
    let p = 0;
    for (const [index,start,size] of previous.layout.parts) {
      const hash = await digest(previous.bytes.subarray(p,p+size));
      known.set(hash,{id:previous.layout.objects[index]!,start});
      p += size;
    }
  }

  const objects: string[] = [];
  const parts: Part[] = [];
  const indexOf = (id: string) => {
    const i = objects.indexOf(id);
    return i === -1 ? objects.push(id)-1 : i;
  };
  const buffer = new Uint8Array(Math.min(data.length,OBJECT_SIZE));
  let length = 0;
  const pending = new Map<string,number>();
  const indices: number[] = [];
  async function flush() {
    if (!length) return;
    const body = buffer.slice(0,length);
    const id = await digest(body);
    const index = indexOf(id);
    uploads.set(id,body);
    for (const i of indices) parts[i]![0] = index;
    for (const [key,start] of pending) known.set(key,{id,start});
    pending.clear();
    indices.length = 0;
    length = 0;
  }
  for (const chunk of ranges(data)) {
    const key = await digest(chunk);
    const stored = known.get(key);
    if (stored) {
      parts.push([indexOf(stored.id),stored.start,chunk.length]);
      continue;
    }
    if (!pending.has(key) && length + chunk.length > OBJECT_SIZE) await flush();
    if (!pending.has(key)) {
      pending.set(key,length);
      buffer.set(chunk,length);
      length += chunk.length;
    }
    indices.push(parts.length);
    parts.push([-1,pending.get(key)!,chunk.length]);
  }
  await flush();
  return {objects,parts};
}

export class BlockReader {
  private cache = new Map<string,Bytes>();
  private size = 0;
  remember(id: string, bytes: Bytes) {
    if (this.cache.has(id)) return;
    this.cache.set(id,bytes);
    this.size += bytes.length;
    while (this.size > MAX_FILE) {
      const first = this.cache.entries().next().value!;
      this.cache.delete(first[0]);
      this.size -= first[1].length;
    }
  }
  async join(send: Request, layout: Layout, length: number, hash: string) {
    if (!Number.isSafeInteger(length) || length < SPLIT_AT || length > MAX_FILE ||
        !Array.isArray(layout.parts) || !Array.isArray(layout.objects) ||
        layout.parts.length > Math.ceil(length/MIN_BLOCK) || layout.objects.length > layout.parts.length)
      throw Error("Invalid attachment size or block count");
    const output = new Uint8Array(length);
    const rangesByObject=new Map<string,[number,number,number][]>();
    let p = 0;
    for (const [i,start,n] of layout.parts) {
      if (![i,start,n].every(Number.isSafeInteger) || i<0 || i>=layout.objects.length ||
          n<1 || n>32768 || start<0 || p+n>length) throw Error("Invalid attachment range");
      const id = layout.objects[i]!;
      if(!rangesByObject.has(id))rangesByObject.set(id,[]);
      rangesByObject.get(id)!.push([start,n,p]);
      p+=n;
    }
    if(p!==length)throw Error("Attachment length mismatch");
    const missing:string[]=[];
    await parallel([...rangesByObject],12,async ([id,ranges])=>{
      const name = blockName(id);
      let body = this.cache.get(id);
      if (!body) {
        const reply=await send("GET",name,undefined,fresh);
        if(reply.status===404){missing.push(name);return}
        body = success(reply,"download attachment").bytes;
        if (body.length>OBJECT_SIZE || await digest(body)!==id) throw Error("Attachment object damaged");
        this.remember(id,body);
      }
      for(const [start,n,offset] of ranges){
        if(start+n>body.length)throw Error("Attachment slice out of bounds");
        output.set(body.subarray(start,start+n),offset);
      }
    });
    if(missing.length)throw new MissingBlock(tr("附件数据块缺失 HTTP 404 ")+missing[0]);
    if (await digest(output)!==hash) throw Error("Attachment digest mismatch");
    return output;
  }
}
