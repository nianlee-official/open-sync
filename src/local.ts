import {tr} from "./i18n.ts";
import {Notice,TFile,type FileManager,type Vault} from "obsidian";
import {parallel} from "./pool.ts";
import {MAX_FILE} from "./blocks.ts";
import {validPath,type View,type Batch,type Files} from "./history.ts";
import {digest,type Bytes} from "./dav.ts";

export function isolateCaseConflicts(paths:Set<string>){
  const names=new Map<string,string[]>(),blocked=new Map<string,string[]>();
  for(const path of paths){
    const key=path.toLowerCase(),list=names.get(key);
    if(list){
      list.push(path);blocked.set(key,list);
      paths.delete(list[0]!);paths.delete(path);
    }else names.set(key,[path]);
  }
  return [...blocked.values()];
}

const same=(a:Bytes,b:Bytes)=>a.length===b.length&&a.every((v,i)=>b[i]===v);
class Edited extends Error{}

export async function replaceUnchanged(vault:Vault,file:TFile,path:string,expected:Bytes,incoming:Bytes,
    unchanged:()=>boolean,check:()=>void){
  const guard=()=>{
    check();
    if(file.path!==path||vault.getAbstractFileByPath(path)!==file||!unchanged())throw new Edited();
  };
  try{
    guard();
    if(file.extension.toLowerCase()==="md"){
      const decoder=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
      let prior:string,next:string;
      try{prior=decoder.decode(expected);next=decoder.decode(incoming)}
      catch{return false}
      if(prior.includes("\0")||next.includes("\0"))return false;
      await vault.process(file,current=>{
        guard();
        if(current!==prior)throw new Edited();
        return next;
      });
    }else{
      // Vault has no binary process(). Do the final comparison synchronously.
      const copy=incoming.slice().buffer;
      const current=new Uint8Array(await vault.readBinary(file));
      guard();
      if(!same(current,expected))throw new Edited();
      await vault.modifyBinary(file,copy);
    }
    return true;
  }catch(error){
    if(error instanceof Edited)return false;
    throw error;
  }
}

export class BulkDelete extends Error{
  readonly token:string;
  readonly paths:string[];
  constructor(token:string,paths:string[]){
    super(tr("将删除远端 ")+paths.length+tr(" 个文件，已暂停。请手动同步并核对删除范围。"));
    this.token=token;this.paths=paths;
  }
}

// Group a bounded stream of uploads without knowledge of the vault or sync baseline.
export async function* uploadBatches(files:AsyncIterable<[string,Bytes]>,removed:ReadonlySet<string>):AsyncGenerator<Batch>{
  let batch:Files=new Map(),size=0;
  const limit=1024*1024;
  for await(const [path,bytes] of files){
    if(batch.size&&size+bytes.length>limit){
      yield {files:batch,size};batch=new Map();size=0;
    }
    batch.set(path,bytes);
    size+=bytes.length;
    if(batch.size>=128||size>=limit){
      yield {files:batch,size};batch=new Map();size=0;
    }
  }
  // Deletions are final only after the local stream has been consumed.
  const deletes=[...removed];
  if(batch.size)yield {files:batch,size,removed:deletes.length?deletes.splice(0,128):undefined};
  for(let i=0;i<deletes.length;i+=128)yield {files:new Map(),size:0,removed:deletes.slice(i,i+128)};
}

type LocalContext={
  vault:Vault;fileManager:FileManager;protectedPath:(p:string)=>boolean;view:View;base:Map<string,string>;
  clean:Map<string,string>;changed:WeakMap<TFile,number>;conflicts:Map<string,string>;
  revision:()=>number;check:()=>void;detail:(kind:string,path:string,reason?:string)=>void;
  approval?:string;
};
export async function planLocal({vault,fileManager,protectedPath,view,base,clean,changed,conflicts,
    revision,check,detail,approval}:LocalContext){
  const removed=new Set<string>(),caseTargets=new Map<string,string>();
  const stats={deleted:0,up:0,down:0,conflicts:0,skipped:0};
  const local=new Map(vault.getFiles().filter(f=>!protectedPath(f.path))
    .map(f=>[f.path,f]));
  const isCurrent=(file:TFile,path:string,version:number|undefined)=>
    file.path===path&&!protectedPath(path)&&vault.getAbstractFileByPath(path)===file&&changed.get(file)===version;
  const paths=new Set([...local.keys(),...view.files.keys(),...view.conflicts.keys(),...view.missing.keys()]);
  for(const p of paths)if(protectedPath(p))paths.delete(p);
  const damaged=[...view.missing.keys()].filter(p=>paths.has(p));
  if(damaged.length)new Notice(tr("迟到附件缺少数据块，历史回收已暂停：")+damaged.slice(0,3).join(tr("、"))+
    tr("。请从原设备或备份恢复到原路径，核对后执行「覆盖当前文件到远端」。"),16000);
  conflicts.clear();
  const collisions=isolateCaseConflicts(paths).filter(group=>{
    const here=group.filter(p=>local.has(p)),there=group.filter(p=>view.files.has(p));
    if(group.length!==2||here.length!==1||there.length!==1||here[0]===there[0]||
       group.some(p=>view.missing.has(p)||view.conflicts.has(p)))return true;
    const old=here[0]!,remote=there[0]!;
    if(view.deleted.has(old)&&base.has(old)){
      caseTargets.set(old,remote);
      paths.add(remote);
    }else if(base.get(remote)===view.hashes.get(remote)&&!base.has(old)&&local.get(old)!.stat.size<=MAX_FILE){
      try{validPath(old)}catch{return true}
      caseTargets.set(remote,old);
      paths.add(old);
      removed.add(remote);
    }else return true;
    return false;
  });

  const versions=new Map<TFile,number|undefined>();
  for(const [old,target] of caseTargets){
    const file=local.get(removed.has(old)?target:old)!;
    versions.set(file,changed.get(file));
  }
  if(collisions.length)new Notice(tr("大小写冲突，已隔离 ")+collisions.length+tr(" 组路径：")+collisions.slice(0,3).join(tr("、")),10000);
  const read=async(f:TFile)=>new Uint8Array(await vault.readBinary(f));
  const mkdir=new Map<string,Promise<unknown>>();
  const ensureParent=async(path:string)=>{
    validPath(path);
    const parts=path.split("/");
    // Never recreate the configured root or any of its ancestors after initial sync.
    for(let i=1;i<parts.length;i++){
      check();
      const parent=parts.slice(0,i).join("/");
      if(!vault.getAbstractFileByPath(parent)){
        if(!mkdir.has(parent)){
          check();
          if(!mkdir.has(parent))mkdir.set(parent,vault.createFolder(parent));
        }
        await mkdir.get(parent);
      }
    }
  };
  const create=async(path:string,data:Bytes)=>{
    await ensureParent(path);
    check();
    if(await vault.adapter.exists(path))throw Error(tr("本地路径已存在：")+path);
    check();
    await vault.createBinary(path,data.slice().buffer);
  };
  const hashes=new Map<string,string>();
  const stamps=new Map<string,string>();
  function skip(path:string,reason:string){
    stats.skipped++;
    detail(tr("跳过"),path,reason);
  }
  function downloaded(path:string){
    stats.down++;
    detail(tr("下载"),path);
  }
  function conflict(group:string[],reason=tr("本地与远程版本不一致")){
    const remote=group.filter(p=>view.files.has(p)||view.conflicts.has(p)||view.missing.has(p));
    for(const p of remote){
      if(group.length===1||remote.length>1)conflicts.set(p,signature(view,p,remote)!);
    }
    stats.conflicts++;
    for(const p of group)detail(tr("冲突"),p,view.missing.has(p)?tr("迟到附件缺块，请从原设备或备份恢复"):reason);
    return remote;
  }
  // Preflight missing files before the first local mutation or staged upload.
  const absent=[...paths].filter(p=>!local.has(p)&&view.files.has(p)&&!view.deleted.has(p));
  const folders=new Set<string>();
  const renamed=new Set(caseTargets.values());
  await parallel(absent,4,async p=>{
    if(renamed.has(p)||view.missing.has(p)||view.conflicts.has(p))return;
    const path=p;
    try{validPath(path)}catch{return}
    if(view.files.get(p)!.length>MAX_FILE)return;
    check();
    const entry=await vault.adapter.stat(path);
    if(entry?.type==="folder"){folders.add(p);return}
    if(entry||vault.getAbstractFileByPath(path)||(base.has(p)&&await vault.adapter.exists(path)))
      throw Error(tr("本地索引尚未就绪：")+path);
    if(base.get(p)===view.hashes.get(p))removed.add(p);
  });
  for(const p of folders){
    paths.delete(p);
    stats.conflicts++;
    detail(tr("冲突"),p,tr("本地同名目录占用文件路径，请改名后同步"));
  }
  // A remote file cannot also be the parent of a newly uploaded local file.
  if(folders.size)for(const p of paths){
    for(let i=p.indexOf("/");i>=0;i=p.indexOf("/",i+1)){
      if(!folders.has(p.slice(0,i)))continue;
      paths.delete(p);removed.delete(p);
      skip(p,tr("上级目录与远端文件同名"));
      break;
    }
  }
  const deletions=[...removed].filter(p=>!caseTargets.has(p));
  if(approval!==undefined||deletions.length>=1000||(deletions.length>=20&&deletions.length>=base.size*0.3)){
    const token=JSON.stringify([view.tips.slice().sort(),deletions.sort().map(p=>[p,base.get(p)])]);
    if(approval!==undefined&&token!==approval)throw Error(tr("删除范围或远端版本已变化，已取消确认，请重新同步"));
    if(approval===undefined)throw new BulkDelete(token,deletions);
  }

  // Bound both the number of simultaneous reads and the bytes read ahead.
  async function* applyLocal():AsyncGenerator<[string,Bytes]>{
    for(const p of view.deleted)if(!local.has(p))base.delete(p);
    for(const [old,target] of caseTargets){
      if(removed.has(old))continue;
      const file=local.get(old)!;
      check();
      if(!isCurrent(file,old,versions.get(file))||protectedPath(target))
        throw Error(tr("改名前文件已变化，请重新同步：")+old);
      await vault.rename(file,target);
      local.delete(old);
      const renamedFile=vault.getAbstractFileByPath(target);
      if(!(renamedFile instanceof TFile))throw Error(tr("改名前文件已变化，请重新同步：")+target);
      local.set(target,renamedFile);
      base.set(target,base.get(old)!);
      base.delete(old);
      detail(tr("改名"),old,target);
    }
    for(const group of collisions){
      check();
      const remote=conflict(group,tr("文件名仅大小写不同"));
      if(remote.length>1)new Notice(tr("请核对各设备文件，选择保留的路径后执行「覆盖当前文件到远端」：")+remote.join(tr("、")),12000);
    }
    const queue=[...paths];
    for(let i=0;i<queue.length;){
      check();
      const group:{p:string,path:string,f?:TFile,bytes?:Bytes,hash?:string,version?:number}[]=[];
      let budget=0;
      while(i<queue.length&&group.length<4){
        const p=queue[i]!,path=p,f=local.get(p);
        const length=f?.stat.size??view.files.get(p)?.length??0;
        if(group.length&&budget+length>512*1024)break;
        i++;
        try{validPath(path)}catch{skip(path,path.length>240?tr("路径超过 240 个字符"):path!==path.normalize("NFC")?tr("路径未使用 NFC 编码"):tr("隐藏路径、保留名称或不兼容字符"));continue}
        if(protectedPath(path)){skip(path,tr("受保护目录"));continue}
        if(length>MAX_FILE){skip(path,tr("超过 16 MiB，实际 ")+length+tr(" 字节"));continue}
        if(view.missing.has(p)){
          clean.delete(path);
          conflict([p]);
          if(!f&&!base.has(p)&&view.files.has(p)){
            await create(path,view.files.get(p)!);
            base.set(p,view.hashes.get(p)!);
            downloaded(path);
          }
          continue;
        }
        const remote=view.hashes.get(p);
        if(f&&remote&&remote===base.get(p)&&clean.get(path)===remote+"|"+length+"|"+f.stat.mtime)continue;
        clean.delete(path);
        group.push({p,path,f,version:f?changed.get(f):undefined});
        budget+=length;
      }
      const before=revision();
      await parallel(group,4,async item=>{
        if(!item.f)return;
        if(item.f.path!==item.path)throw Error(tr("文件已移动：")+item.path);
        item.bytes=await read(item.f);
        item.hash=await digest(item.bytes);
      });
      // Only independent, previously absent files can be created in parallel.
      const fresh=group.filter(item=>!item.f&&!base.has(item.p)&&view.files.has(item.p));
      await parallel(fresh,4,async ({p,path})=>{
        await create(path,view.files.get(p)!);
        base.set(p,view.hashes.get(p)!);
        downloaded(path);
      });
      for(const {p,path,f,bytes,hash,version} of group){
        check();
        if(!f&&fresh.some(item=>item.p===p))continue;
        const versions=view.conflicts.get(p);
        if(versions){
          // Only an exact published version can follow a later explicit resolution.
          // An unpublished local edit must still block the next download.
          if(hash&&versions.some(v=>v.hash===hash))base.set(p,hash);
          conflict([p],tr("远程有多个并发版本，请在保留所需内容的设备上执行「覆盖当前文件到远端」"));continue;
        }
        const remote=view.hashes.get(p),prior=base.get(p);
        const stamp=hash+"|"+f?.stat.size+"|"+f?.stat.mtime;
        if(hash&&hash===remote){
          if(before===revision())clean.set(path,stamp);
          base.set(p,hash);continue;
        }
        if(!remote&&prior&&view.deleted.has(p)&&f&&hash===prior){
          const current=await read(f);
          check();
          if(!isCurrent(f,path,version)||!same(current,bytes!))
            throw Error(tr("删除前文件已变化，请重新同步：")+path);
          if(!await fileManager.trashFile(f))throw Error(tr("本地删除失败：")+path);
          base.delete(p);
          stats.deleted++;
          detail(tr("本地删除"),path,tr("远程已删除，本地内容未改动"));
          continue;
        }
        if(bytes&&hash&&(!remote||remote===prior)){
          if(!remote&&prior&&!view.deleted.has(p))throw Error(tr("远程文件历史缺失：")+p);
          hashes.set(p,hash);
          if(before===revision())stamps.set(p,stamp);
          yield [p,bytes];
          continue;
        }
        if(!remote)continue;
        const incoming=view.files.get(p)!;
        if(!f&&removed.has(p))continue;
        if(!f){
          await create(path,incoming);
          base.set(p,remote);
          downloaded(path);
          continue;
        }
        if(f&&bytes&&hash){
          if(prior!==hash){
            conflict([p],tr("两端内容不同，已暂停此文件，仅在要保留本地版本时执行「覆盖当前文件到远端」"));continue;
          }
          if(!await replaceUnchanged(vault,f,path,bytes,incoming,()=>isCurrent(f,path,version),check)){
            conflict([p],tr("写入前文件已改变或 Markdown 编码不兼容"));continue;
          }
        }else throw Error(tr("本地文件状态已变化：")+path);
        base.set(p,remote);downloaded(path);
      }
    }
  }
  async function verifyDeletes(){
    for(const p of removed){
      const target=caseTargets.get(p);
      if(target?!isCurrent(local.get(target)!,target,versions.get(local.get(target)!)):
         vault.getAbstractFileByPath(p)||await vault.adapter.stat(p)||await vault.adapter.exists(p))
        throw Error(tr("删除前本地文件已变化，请重新同步：")+p);
    }
  }
  function needsCleanup(confirmed:View){
    if(confirmed===view)return false;
    for(const p of removed)if(confirmed.deleted.has(p))return true;
    for(const p of hashes.keys())if(view.hashes.has(p)||view.deleted.has(p))return true;
    for(const p of view.conflicts.keys())if(confirmed.hashes.has(p))return true;
    return false;
  }
  return {removed,verifyDeletes,applyLocal,hashes,stamps,stats,needsCleanup};
}
export function signature(view:View,p:string,group?:string[]){
  const keys=group??[...new Set([...view.hashes.keys(),...view.conflicts.keys(),...view.missing.keys()])].filter(k=>k.toLowerCase()===p.toLowerCase());
  if(!keys.includes(p))return;
  return (keys.length>1?"case:":"")+(keys.some(k=>view.missing.has(k))?"missing:":"")+JSON.stringify([...keys].sort().map(k=>
    [k,view.conflicts.get(k)?.map(v=>v.id)??view.hashes.get(k),view.missing.get(k)?.slice().sort()]));
}
