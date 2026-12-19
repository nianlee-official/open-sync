import {record,array,integer,strings,hash,hashes} from "./validation.ts";
import {tr} from "./i18n.ts";
import {digest,fresh,json,success,textOf,type Bytes,type Request} from "./dav.ts";
import {parallel} from "./pool.ts";
import {pageName} from "./objects.ts";
import type {View} from "./history.ts";
export type Snapshot = { gcHeight:number; deleted:string[]; covered:string[]; live:[string,string[]][]; pages?:string[] };
export function isSnapshot(value:unknown):value is Snapshot{
  return record(value)&&integer(value.gcHeight)&&value.gcHeight>=0&&
    strings(value.deleted)&&hashes(value.covered)&&
    (value.pages===undefined||hashes(value.pages))&&
    array(value.live)&&value.live.every(pair=>array(pair)&&pair.length===2&&hash(pair[0])&&strings(pair[1]));
}
const pageSize=512*1024;
const pageLimit=256;
export function buildSnapshot(base:View):Snapshot {
  const groups=new Map<string,string[]>();
  for(const [path,id] of base.origins){
    if(!groups.has(id))groups.set(id,[]);
    groups.get(id)!.push(path);
  }
  return {gcHeight:base.gcHeight,deleted:[...base.deleted],covered:[...base.seen],live:[...groups]};
}
export async function hydrate(snapshot:Snapshot,send:Request){
  const ids=snapshot.pages;
  if(ids===undefined)return;
  if(!Array.isArray(ids)||!ids.length||ids.length>pageLimit)throw Error(tr("无效的快照页数"));
  const data=new Uint8Array(ids.length*pageSize);
  let end=0;
  await parallel(ids.map((id,i)=>({id,i})),4,async ({id,i})=>{
    const body=success(await send("GET",pageName(id),undefined,fresh),tr("读取快照页")).bytes;
    if(!body.length||body.length>pageSize||(i<ids.length-1&&body.length!==pageSize)||await digest(body)!==id)
      throw Error(tr("快照页校验失败"));
    data.set(body,i*pageSize);
    if(i===ids.length-1)end=i*pageSize+body.length;
  });
  const parsed:unknown=JSON.parse(textOf(data.subarray(0,end)));
  if(!isSnapshot(parsed)||parsed.pages!==undefined)throw Error(tr("快照索引无效"));
  snapshot.gcHeight=parsed.gcHeight;
  snapshot.deleted=parsed.deleted;
  snapshot.live=parsed.live;snapshot.covered=parsed.covered;
}

export async function encodeSnapshot(snapshot:Snapshot|undefined,required:boolean){
  const pages=new Map<string,Bytes>();
  if(snapshot){
    const encoded=json(snapshot);
    if(encoded.length<=pageSize)return {pages,snapshot};
    else if(encoded.length<=pageSize*pageLimit){
      const ids:string[]=[];
      for(let i=0;i<encoded.length;i+=pageSize){
        const page=encoded.subarray(i,i+pageSize);
        const id=await digest(page);
        ids.push(id);pages.set(id,page);
      }
      return {pages,snapshot:{gcHeight:snapshot.gcHeight,deleted:[],covered:[],live:[],pages:ids}};
    }else if(required)throw Error(tr("手动快照超过 128 MiB，已取消回收"));
  }
  return {pages,snapshot:undefined};
}
