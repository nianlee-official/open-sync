import {tr} from "./i18n.ts";
import {array,record,strings,hash,hashes,integer} from "./validation.ts";
import {isSnapshot,buildSnapshot,encodeSnapshot,hydrate,type Snapshot} from "./snapshot.ts";
import {hashPattern,indexPattern,tipPattern,recordName,pageName} from "./objects.ts";
import { createOnly, digest, fresh, json, success, textOf, uid, verifiedPut } from "./dav.ts";
import type { Bytes, Request } from "./dav.ts";
import {parallel} from "./pool.ts";
import { MissingBlock, BlockReader, blockName, split, SPLIT_AT, type Layout } from "./blocks.ts";

export type Batch={files:Files,size:number,removed?:string[]};
export type Files = Map<string, Bytes>;
type Entry = { path: string; hash: string; start: number; size: number; layout?: Layout };
type Header = { v: 1; op: string; parents: string[]; entries: Entry[]; snapshot?: Snapshot; removed?:string[]; caseMerge?:string[] };
type Commit = { id: string; header: Header; files: Files };
type Changes = Map<string,{id:string;entry:Entry}[]>;
type Version = { id: string; hash: string; bytes: Bytes };
export type View = {
  deleted:Set<string>;
  tips: string[];
  seen: Set<string>;
  files: Files;
  hashes: Map<string,string>;
  origins: Map<string,string>;
  layouts: Map<string,Layout>;
  checkpoint?: string;
  sinceCheckpoint: number;
  gcHeight:number;
  missing: Map<string,string[]>;
  conflicts: Map<string, Version[]>;
};
export type Listing = () => Promise<string[]>;

export function journal(send: Request, list: Listing) {

  const transport: Request = (method,name,body,headers) => {
    const marker = name.endsWith(".tip") || name.endsWith(".idx");
    return send(method,marker ? "tips-v1/"+name : name,body,headers);
  };
  return new History(transport,list);
}

export function validPath(path: string) {
  if (!path || path !== path.normalize("NFC") || path.length > 240 ||
      path.split("/").some(s => !s || s.startsWith(".") || /[. ]$/.test(s) ||
        /[<>:"|?*\\]/.test(s) || Array.from(s).some(ch=>ch.charCodeAt(0)<32) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(s))) {
    throw new Error("Non-portable or unsafe path");
  }
}

// The pack format stores a single change batch, including the byte range of
// each unique file. Indexing is independent of mtime and host path syntax.
export async function pack(parents: string[], files: Files, base?: View, snapshot?: Snapshot,
    hashes?: ReadonlyMap<string,string>,caseMerge?:string[],removed?:string[]) {
  const sorted=[...new Set(parents)].sort();
  const resolving=files.size>0&&!!base?.conflicts.size&&[...files].every(([p,b])=>base.conflicts.get(p)?.[0]?.bytes===b);
  const op=(!files.size||resolving)&&!removed?.length&&!snapshot&&sorted.length>1
    ?(await digest(json(["merge",sorted]))).slice(0,32):uid();
  const header: Header = { v: 1, op, parents: sorted, entries: [] };
  if(removed?.length)header.removed=removed;
  if(caseMerge?.length)header.caseMerge=caseMerge;
  const {pages,snapshot:encoded}=await encodeSnapshot(snapshot,!files.size);
  if(encoded)header.snapshot=encoded;
  const uploads = new Map<string,Bytes>();
  const offsets = new Map<string, number>();
  const chunks: Bytes[] = [];
  let total = 0;
  for (const path of [...files.keys()].sort()) {
    validPath(path);
    const bytes = files.get(path)!;
    const hash = hashes?.get(path) ?? await digest(bytes);
    if (bytes.byteLength >= SPLIT_AT) {
      const prev = base?.files.get(path);
      const old = base?.layouts.get(path);
      // Repacking a verified view can retain its exact layout. For changed
      // attachments cap occasional consolidation uploads at 1 MiB.
      const fragmented=old && old.objects.length>=10 && bytes.length<=1024*1024;
      const layout = prev===bytes && old ? old :
        await split(bytes,prev && old && !fragmented ? {bytes:prev,layout:old} : undefined,uploads);
      header.entries.push({path,hash,size:bytes.length,start:0,layout});
      continue;
    }
    if (!offsets.has(hash)) {
      offsets.set(hash, total);
      chunks.push(bytes);
      total += bytes.byteLength;
    }
    header.entries.push({ path, hash, start: offsets.get(hash)!, size: bytes.length });
  }
  let index=json(header);
  if(header.snapshot&&files.size&&4+index.length+total>2*1024*1024){
    delete header.snapshot;
    pages.clear();
    index=json(header);
  }
  const bytes = new Uint8Array(4 + index.length + total);
  new DataView(bytes.buffer).setUint32(0, index.length);
  bytes.set(index, 4);
  let pos = 4 + index.length;
  for (const chunk of chunks) { bytes.set(chunk, pos); pos += chunk.length; }
  if (bytes.length > 2 * 1024 * 1024 || files.size > 128) throw new Error(tr("数据包超出 2 MiB 或 128 个文件限制"));
  const id = await digest(bytes);
  return { id, bytes, uploads, pages, header };
}

function isEntry(value:unknown):value is Entry{
  if(!record(value)||typeof value.path!=="string"||!hash(value.hash)||
      !integer(value.start)||!integer(value.size)||value.start<0||value.size<0)return false;
  const layout=value.layout;
  return layout===undefined||(record(layout)&&hashes(layout.objects)&&array(layout.parts)&&
    layout.parts.every(part=>array(part)&&part.length===3&&part.every(integer)));
}

function parseHeader(bytes:Bytes):Header{
  const data:unknown=JSON.parse(textOf(bytes));
  if(!record(data)||data.v!==1)throw Error(tr("不支持该数据包版本，仅接受 v1"));
  const {op,entries,parents,snapshot,removed,caseMerge}=data;
  if(typeof op!=="string"||!array(entries)||entries.length>128||!entries.every(isEntry)||
     !hashes(parents)||(snapshot!==undefined&&!isSnapshot(snapshot)))throw Error("Invalid commit");
  if(removed!==undefined&&(!strings(removed)||removed.length>128))throw Error(tr("删除记录无效"));
  if(caseMerge!==undefined&&(!strings(caseMerge)||entries.length!==1))throw Error(tr("大小写合并记录无效"));
  return {v:1,op,entries,parents,snapshot,removed,caseMerge};
}

export async function unpack(id: string, bytes: Bytes): Promise<Commit> {
  if (bytes.length < 4 || bytes.length > 2 * 1024 * 1024 || await digest(bytes) !== id)
    throw new Error("Commit integrity error");
  const end = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0) + 4;
  if (end > bytes.length) throw new Error("Short commit");
  const header=parseHeader(bytes.subarray(4,end));
  const files: Files = new Map();
  const names = new Set<string>();
  await parallel(header.entries,4,async e=>{
    validPath(e.path);
    if (names.has(e.path)) throw Error("Invalid file entry");
    names.add(e.path);
    if (e.layout) return;
    if (end + e.start + e.size > bytes.length)
      throw new Error("Invalid pack range");
    const data = bytes.subarray(end + e.start, end + e.start + e.size);
    if (await digest(data) !== e.hash) throw new Error("File integrity error");
    files.set(e.path, data);
  });
  if(header.removed!==undefined){
    for(const path of header.removed){
      validPath(path);
      if(names.has(path))throw Error(tr("删除记录重复"));
      names.add(path);
    }
  }
  if(header.caseMerge!==undefined){
    const selected=header.entries[0]!.path;
    for(const alias of header.caseMerge){
      validPath(alias);
      if(alias===selected||alias.toLowerCase()!==selected.toLowerCase())throw Error(tr("大小写合并路径无效"));
    }
  }
  return { id, header, files };
}

export class History {
  send: Request;
  list: Listing;
  cache = new Map<string, Commit>();
  private blocks = new BlockReader();
  readonly createdBlocks = new Set<string>();
  private latest?: View;
  private discovery?: string;

  constructor(send: Request, list: Listing) {
    this.send = send;
    this.list = list;
  }

  cleanupDue(){
    const view=this.confirmedView();
    if(view.checkpoint)return view.sinceCheckpoint>8;
    // Initial upload packs have no parents and cannot supersede old data.
    let changes=0;
    for(const id of view.seen){
      if(this.cache.get(id)?.header.parents.length&&++changes>=8)return true;
    }
    return false;
  }

  hasMissing(){return !!this.latest?.missing.size}

  confirmedView() {
    if (!this.latest) throw new Error("No confirmed history");
    return this.latest;
  }

  private async read(id: string) {
    const cached = this.cache.get(id);
    if (cached) return cached;
    const reply = success(await this.send("GET", recordName(id), undefined, fresh), "fetch commit");
    const item = await unpack(id, reply.bytes);
    this.cache.set(id, item);
    return item;
  }

  async view(initial = false,listed?:string[]): Promise<View> {
    const names=listed??await this.list();
    const ids=[...new Set(names.filter(n=>tipPattern.test(n)).map(n=>n.slice(2,-4)))].sort();
    const published=new Set(ids);
    const hints=names.filter(n=>indexPattern.test(n)).sort().reverse();
    // A staged index is invisible until its publication marker exists.
    const checkpoints=hints.map(n=>n.slice(11,-4)).filter(id=>published.has(id));
    const checkpoint=checkpoints[0];
    if (!ids.length && (!initial || this.latest?.tips.length)) throw new Error("Empty or missing history");
    const discovery = JSON.stringify([ids,checkpoint]);
    if (this.latest && discovery === this.discovery) return this.latest;
    const state = await this.advance(ids,checkpoint) ?? await this.replay(ids,checkpoint,checkpoints);
    for (const id of this.latest?.tips ?? []) {
      if (!state.seen.has(id)) throw Error("Previously visible history disappeared");
    }
    this.verified=undefined;
    this.latest = state;
    this.discovery = discovery;
    // Keep only current objects when an index can rebuild the earlier history.
    if (state.checkpoint) {
      const live = new Set(state.origins.values());
      const snapshot = this.cache.get(state.checkpoint)?.header.snapshot;
      for (const [id] of snapshot?.live ?? []) live.add(id);
      for (const old of snapshot?.covered ?? []) if (!live.has(old)) this.cache.delete(old);
    }
    return state;
  }

  private verified?:View;

  // Detached data only: never retain a transport or credentials across reload.
  seed(){
    return {view:this.confirmedView(),cache:this.cache};
  }

  handoff(){
    if(!this.latest||this.latest.missing.size||this.latest.conflicts.size)return;
    const cache=new Map<string,Commit>();
    let budget=16*1024*1024;
    for(const id of new Set(this.latest.origins.values())){
      const commit=this.cache.get(id);
      if(!commit)continue;
      for(const bytes of commit.files.values())budget-=bytes.length;
      if(budget<0)return;
      cache.set(id,commit);
    }
    for(const path of this.latest.layouts.keys())budget-=this.latest.files.get(path)!.length;
    if(budget>=0)return {view:this.latest,cache};
  }

  reuseVerified(source:ReturnType<History["seed"]>,tags:Map<string,string>,
      listed:Map<string,string>,validators:Map<string,string>){
    const unchanged=(name:string)=>{
      const tag=tags.get(name);
      if(!tag||tag!==listed.get(name))return false;
      validators.set(name,tag);
      return true;
    };
    const previous=source.view;
    const files:Files=new Map();
    for(const [path,id] of previous.origins){
      const commit=source.cache.get(id);
      if(!commit||!unchanged(recordName(id)))continue;
      if(!commit.header.snapshot)this.cache.set(id,commit);
      const layout=previous.layouts.get(path);
      if(layout&&layout.objects.every(key=>unchanged(blockName(key))))files.set(path,previous.files.get(path)!);
    }
    this.verified={...previous,files};
  }

  private async content(id:string,entry:Entry){
    const {path,hash,layout,size}=entry;
    if(!layout)return this.cache.get(id)!.files.get(path)!;
    const verified=this.verified;
    if(verified?.files.has(path)&&verified.origins.get(path)===id&&verified.hashes.get(path)===hash)
      return verified.files.get(path)!;
    if(this.latest?.hashes.get(path)===hash)return this.latest.files.get(path)!;
    return this.blocks.join(this.send,layout,size,hash);
  }

  private async advance(ids:string[],checkpoint?:string): Promise<View|undefined> {
    const base = this.latest;
    if (!base?.tips.length || base.missing.size || base.conflicts.size || checkpoint!==base.checkpoint) return;
    const extra = ids.filter(id=>!base.seen.has(id));
    if (extra.length!==1) return;
    const id=extra[0]!;
    const {header}=await this.read(id);
    if(header.caseMerge||header.removed)return;
    if (header.parents.length!==base.tips.length || !base.tips.every(p=>header.parents.includes(p))) return;
    if (header.entries.some(e=>!base.files.has(e.path))) return;
    const files=new Map(base.files), hashes=new Map(base.hashes);
    const origins=new Map(base.origins), layouts=new Map(base.layouts);
    for (const entry of header.entries) {
      const {path,layout,hash}=entry;
      const content=await this.content(id,entry);
      files.set(path,content);
      hashes.set(path,hash);
      origins.set(path,id);
      if (layout) layouts.set(path,layout);
      else layouts.delete(path);
    }
    return { gcHeight:base.gcHeight,deleted:base.deleted,files,hashes,origins,layouts,tips:[id],seen:new Set(base.seen).add(id),
      missing:new Map(),conflicts:new Map(),checkpoint,sinceCheckpoint:base.sinceCheckpoint+1 };
  }

  private async restoreSnapshot(checkpoint:string,seen:Set<string>,parents:Set<string>,changes:Changes){
    const item = await this.read(checkpoint);
    const snapshot = item.header.snapshot;
    if(snapshot)await hydrate(snapshot,this.send);
    const anchor = item.header.parents[0];
    if (!snapshot || !anchor || item.header.parents.length !== 1 ||
        !snapshot.covered.includes(anchor) || snapshot.covered.includes(checkpoint))
      throw Error("Malformed snapshot");
    for (const id of snapshot.covered) {
      if (!hashPattern.test(id) || seen.has(id)) throw Error("Invalid snapshot coverage");
      seen.add(id);
      parents.add(id);
    }
    await parallel(snapshot.live,12,async ([id])=>{
      if(!seen.has(id))throw Error("Snapshot outside history");
      await this.read(id);
    });
    for (const [id,paths] of snapshot.live) {
      if (!seen.has(id)) throw Error("Snapshot outside history");
      const entries = new Map((await this.read(id)).header.entries.map(e=>[e.path,e]));
      for (const path of paths) {
        const entry = entries.get(path);
        if (!entry || changes.has(path)) throw Error("Invalid snapshot reference");
        changes.set(path,[{id,entry}]);
      }
    }
    return anchor;
  }

  private async replay(ids: string[], checkpoint?: string, checkpoints:string[]=[]): Promise<View> {
    const parents = new Set<string>();
    const seen = new Set<string>();
    const ancestors = new Map<string, Set<string>>();
    const changes:Changes=new Map();
    const late=new Set<string>();
    const anchor=checkpoint?await this.restoreSnapshot(checkpoint,seen,parents,changes):undefined;
    const deleted=new Set<string>();
    if(checkpoint){
      const paths=this.cache.get(checkpoint)!.header.snapshot!.deleted;
      if(!Array.isArray(paths))throw Error(tr("删除索引无效"));
      for(const path of paths){validPath(path);deleted.add(path)}
    }
    const skipped=seen.size;
    const covered=new Set(seen);
    // Descendants inherit the entire snapshot through its anchor. Keep one
    // shared coverage set instead of copying it into every later commit.
    if(anchor)ancestors.set(anchor,new Set());
    const gc=checkpoint&&this.cache.get(checkpoint)!.header.entries.length===0;
    let branched = false;
    const visit = async (id: string, depth: number) => {
      if (seen.has(id)) return;
      if (depth > 2048 || seen.size - skipped > 4096) throw new Error("History exceeds replay limits");
      const item = await this.read(id);
      const prior = new Set<string>();
      if(item.header.parents.length>1){
        const pending=item.header.parents.filter(p=>!seen.has(p)&&!this.cache.has(p));
        if(pending.length>4096)throw Error(tr("提交数量超过上限"));
        await parallel(pending,12,p=>this.read(p));
      }
      for (const parent of item.header.parents) {
        parents.add(parent);
        if (checkpoint && seen.has(parent) && !ancestors.has(parent)) branched=true;
        await visit(parent, depth + 1);
        prior.add(parent);
        for (const older of ancestors.get(parent) ?? []) prior.add(older);
      }
      // Only branches rooted before GC may legitimately reference reclaimed blocks.
      if(gc&&checkpoint&&!prior.has(checkpoint)&&item.header.parents.some(p=>covered.has(p)||late.has(p)))
        late.add(id);
      const inheritsSnapshot=anchor!==undefined&&prior.has(anchor);
      const superseded=(v:{id:string})=>prior.has(v.id)||(inheritsSnapshot&&covered.has(v.id));
      ancestors.set(id, prior);
      seen.add(id);
      // Retire only spellings in the confirmed ancestry. Concurrent edits survive.
      for(const alias of [...item.header.caseMerge??[],...item.header.removed??[]]){
        deleted.add(alias);
        const concurrent=(changes.get(alias)??[]).filter(v=>!superseded(v));
        if(concurrent.length)changes.set(alias,concurrent);
        else changes.delete(alias);
      }
      for (const e of item.header.entries) {
        const other = (changes.get(e.path) || []).filter(v=>!superseded(v));
        other.push({ id, entry:e });
        changes.set(e.path, other);
      }
    };
    await parallel(ids.filter(id=>!seen.has(id)&&!this.cache.has(id)),12,id=>this.read(id));
    for (const id of ids) await visit(id, 0);
    if(checkpoint&&!seen.has(checkpoint))throw Error(tr("未能读取已发布的快照"));
    if(branched&&checkpoint&&(await this.read(checkpoint)).header.entries.length){
      // Only an ancestry mismatch permits replay. Never bypass integrity failures.
      // An empty checkpoint is the last GC boundary. Its predecessors may be gone.
      for(const id of checkpoints.slice(1)){
        if(!(await this.read(id)).header.entries.length)return this.replay(ids,id);
      }
      return this.replay(ids);
    }
    const selected=await this.selectVersions(changes,late);
    for(const path of changes.keys())deleted.delete(path);
    const gcHeight=checkpoint?this.cache.get(checkpoint)!.header.snapshot!.gcHeight:0;
    if(!Number.isSafeInteger(gcHeight)||gcHeight<0||gcHeight>skipped+1)throw Error(tr("快照回收位置无效"));
    return {...selected,gcHeight,deleted,checkpoint,sinceCheckpoint:seen.size-skipped,seen,tips:ids.filter(id=>!parents.has(id))};
  }

  private async selectVersions(changes:Changes,late:Set<string>){
    const missing=new Map<string,string[]>();
    const freshBlocks=new BlockReader();
    const files: Files = new Map();
    const hashes = new Map<string,string>();
    const origins = new Map<string,string>();
    const layouts = new Map<string,Layout>();
    const conflicts = new Map<string, Version[]>();
    for (const [path, refs] of changes) {
      const versions: Version[] = [];
      for (const {id,entry} of refs) {
        try{
          const bytes=late.has(id)&&entry.layout
            ?await freshBlocks.join(this.send,entry.layout,entry.size,entry.hash)
            :await this.content(id,entry);
          versions.push({id,hash:entry.hash,bytes});
        }catch(error){
          if(!(error instanceof MissingBlock)||!late.has(id))throw error;
          missing.set(path,[...(missing.get(path)??[]),id]);
        }
      }
      if(!versions.length)continue;
      if (versions.length===1 || versions.every(v=>v.hash===versions[0]!.hash)) {
        const {id,hash,bytes} = versions[0]!;
        const layout = refs.find(ref=>ref.id===id)!.entry.layout;
        files.set(path,bytes);
        hashes.set(path,hash);
        origins.set(path,id);
        if (layout) layouts.set(path,layout);
      } else conflicts.set(path, versions.sort((a,b) => a.id.localeCompare(b.id)));
    }
    return {files,hashes,origins,layouts,conflicts,missing};
  }

  async resolve(base:View,path:string,bytes:Bytes,check:()=>Promise<void>){
    if(!base.missing.has(path)&&!base.conflicts.has(path)&&!base.files.has(path))throw Error(tr("冲突路径已失效"));
    const aliases=[...new Set([...base.hashes.keys(),...base.conflicts.keys(),...base.missing.keys()])].filter(
      p=>p!==path&&p.toLowerCase()===path.toLowerCase());
    const record=await pack(base.tips,new Map([[path,bytes]]),base.missing.has(path)?undefined:base,undefined,undefined,aliases);
    await this.stage(record);
    await check();
    await this.publishStaged(base,record);
  }

  async stageMerge(view:View){
    if(view.tips.length<2||view.missing.size||view.conflicts.size)throw Error(tr("无法自动合并分支"));
    const head=await pack(view.tips,new Map());
    await this.stage(head);
    return head;
  }

  async stageBatches(view:View,batches:AsyncGenerator<Batch>,first:IteratorYieldResult<Batch>,
      hashes:ReadonlyMap<string,string>,upload:{limit:number,cap:number},check:()=>void){
    // Sibling packs contain disjoint paths. Only the final merge is published.
    const parents:string[]=[];
    let single:Awaited<ReturnType<typeof pack>>|undefined;
    let next:IteratorResult<Batch>=first;
    while(!next.done){
      const group:Batch[]=[];
      let total=0;
      const width=upload.limit;
      while(!next.done&&group.length<width&&(!group.length||total+next.value.size<=width*1024*1024)){
        group.push(next.value);total+=next.value.size;
        next=await batches.next();
      }
      if(parents.length+group.length+view.sinceCheckpoint>4095)
        throw Error(tr("历史数据包数量过多，请先回收历史或缩小同步范围"));
      await parallel(group,width,async batch=>{
        check();
        const record=batch.removed?await pack(view.tips,batch.files,view,undefined,hashes,undefined,batch.removed)
          :await this.prepare(view,batch.files,undefined,hashes,
          next.done&&group.length===1&&!parents.length);
        await this.stage(record,group.length===1?upload.cap:1);
        if(!parents.length)single=record;
        parents.push(record.id);
      });
    }
    const head=parents.length===1?single!:await pack(parents,new Map());
    if(parents.length>1)await this.stage(head);
    return head;
  }

  async checkpointRecord(base:View,full=true,repacked=new Map<string,string>()) {
    if(base.tips.length!==1||base.missing.size||base.conflicts.size)throw Error(tr("请先处理分支和冲突"));
    const snapshot=buildSnapshot(base);
    for(const group of snapshot.live){
      const replacement=repacked.get(group[0]);
      if(replacement){
        group[0]=replacement;
        snapshot.covered.push(replacement);
      }
    }
    if(full)snapshot.gcHeight=snapshot.covered.length+1;
    return pack(base.tips,new Map(),base,snapshot);
  }

  async prepare(base: View, files: Files, staged?: string, hashes?: ReadonlyMap<string,string>,
      final = true) {
    if (!files.size) throw new Error("No changes");
    for(const [path,bytes] of files){
      const versions=base.conflicts.get(path);
      if(base.missing.has(path)||(versions&&versions[0]!.bytes!==bytes))throw Error("Resolve conflict first");
    }
    let snapshot: Snapshot|undefined;
    if (final && !staged && base.tips.length===1 && !base.missing.size && !base.conflicts.size && base.sinceCheckpoint>=64 &&
        base.seen.size-new Set(base.origins.values()).size>=16) {
      snapshot=buildSnapshot(base);
    }
    return pack(staged ? [staged] : base.tips, files, base, snapshot, hashes);
  }

  async stage(record: Awaited<ReturnType<typeof pack>>,limit=3) {
    await parallel([...record.pages],limit,async ([id,page])=>verifiedPut(this.send,pageName(id),page));
    await parallel([...record.uploads],limit,async ([id,body])=>{
      if(await verifiedPut(this.send,blockName(id),body))this.createdBlocks.add(id);
      this.blocks.remember(id,body);
    });
    await verifiedPut(this.send, recordName(record.id), record.bytes);
    this.cache.set(record.id, await unpack(record.id, record.bytes));
  }

  async publish(base: View, record: Awaited<ReturnType<typeof pack>>) {
    await this.stage(record);
    return this.publishStaged(base,record);
  }

  async publishStaged(base:View,record:Awaited<ReturnType<typeof pack>>) {
    if (record.header.snapshot) {
      const height = String(base.seen.size).padStart(8,"0");
      await verifiedPut(this.send,"s-"+height+"-"+record.id+".idx",new Uint8Array([1]));
    }
    const marker=await this.send("PUT","r-"+record.id+".tip",new Uint8Array([1]),createOnly);
    if(marker.status!==412)success(marker,"publish marker");
    const now = await this.view();
    if (!now.seen.has(record.id)) throw new Error("Cannot confirm publication");
    return true;
  }
}
