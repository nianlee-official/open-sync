import {tr} from "./i18n.ts";
import {busyPattern,markerId,payload} from "./objects.ts";
import {desktopTransport,type Transport} from "./transport.ts";
import {delay} from "./timers.ts";
import { textOf, uid, success, type Request } from "./dav.ts";
import { journal,validPath } from "./history.ts";
import {Lane,RequestGate,type Limits,type Profile,maximum} from "./adaptive.ts";

export type Config={url:string,user:string,remote:string,auto:boolean,intervalMinutes?:number,limits?:Limits};
export function validate(c:Config){
  for(const key of ["upload","download"] as const){
    const cap=c.limits?.[key]??maximum[key];
    if(!Number.isInteger(cap)||cap<1||cap>maximum[key])throw Error(tr("并发上限无效"));
  }
  const u=new URL(c.url);
  if(!["https:","http:"].includes(u.protocol)||u.username||u.password||u.search||u.hash)
    throw Error(tr("请填写完整的 WebDAV 目录地址，认证信息单独填写"));
  if(c.user.includes(":")) throw Error(tr("用户名不能包含冒号"));
  if(!c.remote||c.remote.includes("/"))throw Error(tr("远程文件夹请填写单个目录名"));
  validPath(c.remote);
  if(!u.pathname.endsWith("/"))u.pathname+="/";
  return u.href;
}

export function connect(c:Config,password:string,saved?:Profile,createTransport:Transport=desktopTransport){
  const root=validate(c);
  // GET and DAV:getetag sometimes differ only in outer quotes.
  const validators=new Map<string,string>(),listed=new Map<string,string>();
  function validator(etag:string|undefined,size:number){
    const tag=etag?.trim();
    return tag&&!/^W\//i.test(tag)&&size>0?size+"|"+tag.replace(/^"(.+)"$/,"$1"):"";
  }
  const upload=new Lane("upload",c.limits?.upload,saved?.upload);
  const download=new Lane("download",c.limits?.download,saved?.download);
  const gate=new RequestGate(Math.max(c.limits?.upload??maximum.upload,c.limits?.download??maximum.download),saved?.requests);
  const learned=()=>({upload:upload.recommended,download:download.recommended,requests:gate.learned});
  const once=createTransport(c.user,password);
  const mobile=once.mobile;
  const stop=(error:Error)=>{upload.abort(error,true);download.abort(error,true)};
  if(mobile)mobile.onTimeout=stop;
  const wait=<T>(work:()=>Promise<T>)=>mobile?mobile.wait(work):work();
  const raw:Request=async(method,name,body,headers)=>{
    const url=new URL(name,root);
    if(!url.href.startsWith(root)) throw Error(tr("目录越界"));
    return await gate.run(()=>once(url,method,body,headers))??{status:401,bytes:new Uint8Array()};
  };
  const prefix=encodeURIComponent(c.remote)+"/";
  // A server-wide throttle during discovery or publication affects both lanes.
  const send:Request=async(method,name,body,headers)=>{
    try{
      const reply=await wait(()=>raw(method,name,body,headers));
      if([408,429,503,504].includes(reply.status))stop(Error("WebDAV HTTP "+reply.status));
      return reply;
    }catch(e){
      if(/超时|timed out|ETIMEDOUT/i.test(String(e)))stop(Error(String(e)));
      throw e;
    }
  };
  async function list(path:string,depth:string){
    const body=new TextEncoder().encode('<propfind xmlns="DAV:"><prop><resourcetype/><getcontentlength/><getetag/></prop></propfind>');
    // A concurrent marker removal can invalidate a server's directory enumeration.
    // Only repeat the read. Never replay a mutation or treat an error as empty.
    const query=()=>send("PROPFIND",path,body,{Depth:depth,"Content-Type":"application/xml; charset=utf-8"});
    let r=await query();
    for(const ms of [60,180]){
      if(r.status!==500)break;
      await delay(ms);
      r=await query();
    }
    if(r.status===404)return null;
    if(r.status!==207)throw Error("WebDAV PROPFIND HTTP "+r.status+tr("，请核对目录和认证"));
    const xml=new DOMParser().parseFromString(textOf(r.bytes),"application/xml");
    const rows=Array.from(xml.getElementsByTagNameNS("DAV:","response"));
    if(!rows.length||xml.getElementsByTagName("parsererror").length) throw Error(tr("无效的 WebDAV 目录响应"));
    const dir=new URL(path,root);
    // A reverse proxy can strip the mount prefix from every DAV href.
    const paths=rows.map(row=>{
      const href=row.getElementsByTagNameNS("DAV:","href")[0]?.textContent;
      if(!href)throw Error(tr("目录响应缺少路径"));
      const location=new URL(href,dir);
      if(location.search||location.hash)throw Error(tr("无法确认远程路径：")+href);
      return decodeURIComponent(location.pathname).replace(/\/$/,"");
    });
    const expected=paths.reduce((a,b)=>a.length<=b.length?a:b);
    if(path&&!expected.endsWith("/"+decodeURIComponent(path.slice(0,-1))))
      throw Error(tr("无法确认远程目录：")+expected);
    const entries:{name:string,size:number,tag:string}[]=[];
    let self=false;
    for(const [i,row] of rows.entries()){
      const full=paths[i]!;
      const prop=Array.from(row.getElementsByTagNameNS("DAV:","propstat")).find(p=>
        /\s200\b/.test(p.getElementsByTagNameNS("DAV:","status")[0]?.textContent??"")&&
        p.getElementsByTagNameNS("DAV:","resourcetype").length);
      if(!prop)throw Error(tr("无法确认远程文件类型：")+full);
      const folder=prop.getElementsByTagNameNS("DAV:","collection").length>0;
      if(full===expected&&folder&&!self){self=true;continue}
      const name=full.slice(expected.length+1);
      const allowed=path===prefix?(folder?name==="tips-v1":payload.test(name)):!folder&&(markerId(name)||busyPattern.test(name));
      if(depth!=="1"||!full.startsWith(expected+"/")||!allowed)
        throw Error(tr("远程同步目录包含非同步项目：")+full+tr("。请移出该项目或改用独立目录。"));
      const size=Number(row.getElementsByTagNameNS("DAV:","getcontentlength")[0]?.textContent);
      const tag=validator(prop.getElementsByTagNameNS("DAV:","getetag")[0]?.textContent??undefined,size);
      entries.push({name,tag,size:Number.isSafeInteger(size)&&size>=0?size:0});
    }
    if(!self)throw Error(tr("无法确认远程目录：")+expected);
    return entries;
  }
  async function open(create=true){
    if(!await list("","0"))throw Error(tr("请先在服务器上创建指定的父目录"));
    let rows=await list(prefix,"1");
    if(!create&&!rows?.length)return;
    if(!rows){
      success(await send("MKCOL",prefix),tr("创建同步目录"));
      rows=await list(prefix,"1");
    }
    if(!rows)throw Error(tr("远程目录缺失"));
    if(!rows.length)success(await send("MKCOL",prefix+"tips-v1/"),tr("创建索引目录"));
    else if(!rows.some(row=>row.name==="tips-v1"))throw Error(tr("缺少 v1 索引目录，拒绝写入"));
    await markers();
  }
  const transport:Request=async(method,name,data,h)=>{
    const request=()=>raw(method,prefix+name,data,h);
    if(payload.test(name)){
      if(method==="PUT")return wait(()=>upload.transfer(request,data?.length));
      if(method==="GET"){
        const reply=await wait(()=>download.transfer(request,undefined,name.startsWith("b-")));
        const token=validator(reply.etag,reply.bytes.length);
        if(token&&reply.status===200)validators.set(name,token);
        else validators.delete(name);
        return reply;
      }
    }
    return send(method,prefix+name,data,h);
  };
  async function markers(){
    const names=await list(prefix+"tips-v1/","1");
    if(!names)throw Error(tr("远程索引目录缺失"));
    return names.map(row=>row.name);
  }
  const reader=()=>journal(transport,markers);
  const history=reader();
  function exclusive<T>(gc:boolean,work:(names:string[])=>Promise<T>){
    const run=()=>withMarker(gc,work);
    return mobile?mobile.wait(run,true):run();
  }
  async function withMarker<T>(gc:boolean,work:(names:string[])=>Promise<T>){
    if(gc)await inspect();
    const token=(gc?"gc-":"write-")+uid()+".busy";
    const key="tips-v1/"+token;
    // Await the real registration even if the outer caller has timed out.
    const register=mobile?raw:send;
    success(await register("PUT",prefix+key,new Uint8Array([1])),tr("登记写入"));
    let completed=false;
    try{
      const names=await markers();
      if(!names.includes(token)||names.some(n=>n!==token&&busyPattern.test(n)
        &&(gc||n.startsWith("gc-"))))throw Error(tr("其他设备正在写入或回收，请稍后重试"));
      const result=await work(names);
      completed=true;
      return result;
    }finally{
      // Never let a late DELETE or tip cross the marker boundary. Losing
      // this process leaves the marker intact; no other instance owns it.
      const remove=()=>once(new URL(prefix+key,root),"DELETE",undefined,undefined,true);
      try{
        if(mobile&&!await mobile.drain())throw Error(tr("WebDAV 请求失败"));
        success(await gate.run(remove)??await remove(),tr("清除写入标记 ")+token);
      }catch(error){
        if(completed)throw error;
      }
    }
  }
  async function inventory(){
    const rows=await list(prefix,"1");
    if(!rows)throw Error(tr("远程目录缺失"));
    listed.clear();
    for(const row of rows)if(row.tag)listed.set(row.name,row.tag);
    for(const key of validators.keys())if(!listed.has(key))validators.delete(key);
    return new Map(rows.map(r=>[r.name,r.size]));
  }
  async function inspect(){return (await Promise.all([inventory(),markers()]))[1]}
  return {open,validators,listed,history,reader,transport,inventory,markers,exclusive,inspect,upload,download,learned,
    takeDiagnostic:()=>gate.takeDiagnostic()};
}
