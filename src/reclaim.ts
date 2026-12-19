import {tr} from "./i18n.ts";
import {busyPattern,markerId,removable,pageName} from "./objects.ts";
import {blockName} from "./blocks.ts";
import {digest,fresh,json,success} from "./dav.ts";
import {parallel} from "./pool.ts";
import {unpack,pack,type View,type History} from "./history.ts";
import type {connect} from "./server.ts";
type Server=ReturnType<typeof connect>;
export type Preview={target:string,signature:string,count:number,bytes:number};
function verify(before:View,after:View,tip:string){
  if(after.checkpoint!==tip||after.tips.length!==1||after.tips[0]!==tip||
     after.deleted.size!==before.deleted.size||[...before.deleted].some(p=>!after.deleted.has(p))||
     after.missing.size||after.conflicts.size||after.hashes.size!==before.hashes.size||
     [...before.hashes].some(([p,h])=>after.hashes.get(p)!==h)||
     before.seen.size>after.seen.size)throw Error(tr("远程版本或校验结果变化，请重新扫描"));
  for(const id of before.seen)if(!after.seen.has(id))throw Error(tr("远程版本或校验结果变化，请重新扫描"));
}
type Scan={target:string,markers:string[],preview?:Preview,automatic?:boolean,incremental?:boolean,source?:Server,orphans?:readonly string[]};
export async function reclaim(server:Server,tips:string[],check:()=>void,scan:Scan):Promise<Preview>{
  const {target,markers,preview,automatic,incremental,source,orphans=[]}=scan;
  const inventory=await server.inventory();
  function seed(reader:History){
    if(!incremental||!source)return;
    reader.reuseVerified(source.history.seed(),source.validators,server.listed,server.validators);
  }
  const reader=server.reader();
  seed(reader);
  const view=await reader.view(true,markers);
  if(tips.some(id=>!view.seen.has(id)))throw Error(tr("远程历史不完整"));
  if(view.missing.size)throw Error(tr("迟到附件的数据块缺失，请先恢复附件再回收历史"));
  if(view.conflicts.size||view.tips.length>1)throw Error(tr("远程存在冲突或多个分支，暂时无法回收"));
  if(automatic&&(tips.length!==1||view.tips[0]!==tips[0]))throw Error(tr("远程已变化"));

  const keep=new Set(view.origins.values());
  const live=new Set([...view.layouts.values()].flatMap(l=>l.objects.map(blockName)));
  const repacked=new Map<string,string>();
  const replacements:Awaited<ReturnType<typeof pack>>[]=[];
  let budget=4*1024*1024;
  let affected=false;
  const obsolete=new Set<string>(),blocks=new Set<string>(),indexes=new Set<string>();
  const reuse=view.checkpoint&&view.checkpoint===view.tips[0]&&
    reader.cache.get(view.checkpoint)?.header.entries.length===0?view.checkpoint:undefined;
  if(reuse)keep.add(reuse);
  // Only consider payloads proven to belong to this published history.
  // Unpublished uploads require separate local evidence below.
  // The snapshot may cover years of commits already removed from storage.
  for(const name of inventory.keys()){
    if(!name.startsWith("c-"))continue;
    const id=name.slice(2,-4);
    if(!view.seen.has(id))continue;
    check();
    const item=reader.cache.get(id)??await unpack(id,success(await server.transport("GET",name),tr("读取历史")).bytes);
    const entries=item.header.entries;
    // Commit reachability, not the set of recently edited paths, determines liveness.
    if(!keep.has(id)&&(entries.length||item.header.removed?.length))affected=true;
    if(automatic&&!reuse&&keep.has(id)&&entries.length>1){
      const remaining=entries.filter(e=>view.origins.get(e.path)===id);
      // Count unique inline payloads only. Layouts reference separate blocks.
      const inline=(list:typeof entries)=>[...new Map(list.filter(e=>!e.layout)
        .map(e=>[e.hash,e.size])).values()].reduce((sum,size)=>sum+size,0);
      const total=inline(entries),bytes=inline(remaining);
      const stale=total-bytes;
      if(remaining.length&&bytes<=budget&&stale>=8192&&stale>=total*(stale>=65536?0.15:0.25)){
        const files=new Map(remaining.map(e=>[e.path,view.files.get(e.path)!]));
        const replacement=await pack(view.tips,files,view);
        if(replacement.uploads.size)throw Error(tr("重打包不应产生新附件块"));
        replacements.push(replacement);
        repacked.set(id,replacement.id);
        keep.delete(id);
        affected=true;
        budget-=bytes;
      }
    }
    for(const hash of item.header.snapshot?.pages??[]){
      const key=pageName(hash);
      if(id===reuse)live.add(key);
      else if(inventory.has(key))blocks.add(key);
    }
    for(const e of entries)for(const hash of e.layout?.objects??[]){
      const key=blockName(hash);
      if(!live.has(key)&&inventory.has(key)){blocks.add(key);affected=true}
    }
    if(!keep.has(id))obsolete.add(name);
  }
  // Only a full, exclusive pass can consume local creation receipts.
  if(automatic&&!incremental)for(const hash of orphans){
    check();
    const key=blockName(hash);
    if(!inventory.has(key)||live.has(key)||blocks.has(key))continue;
    const read=success(await server.transport("GET",key,undefined,fresh),tr("读取历史"));
    if(await digest(read.bytes)!==hash)throw Error(tr("远程版本或校验结果变化，请重新扫描"));
    blocks.add(key);
  }
  if(incremental&&!affected&&!reuse)return {target,signature:"",count:0,bytes:0};
  for(const n of markers){
    const id=markerId(n);
    if(id&&view.seen.has(id)&&id!==reuse)indexes.add("tips-v1/"+n);
  }
  // Never remove a record before its unused block references have been processed.
  const checkpoint=!reuse&&(blocks.size||obsolete.size)?await reader.checkpointRecord(view,!incremental,repacked):undefined;
  for(const hash of checkpoint?.pages.keys()??[])live.add(pageName(hash));
  for(const key of live)blocks.delete(key);
  const files=[...blocks,...indexes,...obsolete];
  const result={target,signature:await digest(json([target,view.tips,[...files].sort()])),count:files.length,
    bytes:files.reduce((n,f)=>n+(inventory.get(f)??0),0)};
  if(!blocks.size&&!obsolete.size&&(!reuse||!indexes.size))result.count=0;
  if(!preview&&(!automatic||!result.count))return result;
  if(preview&&(result.signature!==preview.signature||!result.count))throw Error(tr("预览已变化，请重新扫描"));
  check();
  const token=markers.find(n=>n.startsWith("gc-")&&busyPattern.test(n));
  const expected=new Set(markers);
  async function guard(){
    check();
    const current=await server.markers();
    if(!token||!current.includes(token)||current.length!==expected.size||
        current.some(n=>!expected.has(n)||(busyPattern.test(n)&&n!==token)))
      throw Error(tr("远程状态变化，已暂停清理"));
    check();
  }
  await guard();
  let tip=reuse;
  if(!tip){
    const record=checkpoint!;
    // Replacement packs are staged and read back first. The single checkpoint
    // publishes the new index; no user-facing edits are manufactured.
    await parallel(replacements,server.upload.limit,async item=>{check();await reader.stage(item)});
    check();
    await reader.publish(view,record);
    tip=record.id;
    expected.add("r-"+tip+".tip");
    expected.add("s-"+String(view.seen.size).padStart(8,"0")+"-"+tip+".idx");
  }
  async function verifyCurrent(fresh:History){
    if(incremental&&source){await server.inventory();seed(fresh)}
    verify(view,await fresh.view(),tip!);
  }
  await verifyCurrent(server.reader());
  let removed=0;
  try{
    // Drain each phase before deleting anything that proves ownership of its blocks.
    for(const phase of [blocks,indexes,obsolete]){
      const keys=[...phase];
      for(let i=0;i<keys.length;i+=16){
        await guard();
        await parallel(keys.slice(i,i+16),Math.min(4,server.upload.limit),async key=>{
          check();
          if(!removable(key))throw Error(tr("回收路径无效"));
          success(await server.transport("DELETE",key),tr("回收 ")+key);
          if(key.startsWith("tips-v1/"))expected.delete(key.slice(8));
          removed++;
        });
      }
    }
    // Automatic maintenance owns a separate connection with an unused history cache.
    const verified=automatic?server.history:server.reader();
    await verifyCurrent(verified);
  }catch(e){throw Error(tr("已删除 ")+removed+tr(" 项，请重新扫描。")+String(e))}
  return result;
}
