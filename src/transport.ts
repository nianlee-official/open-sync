import type {requestUrl} from "obsidian";
import {utf8,type Bytes,type Reply} from "./dav.ts";
import {cancel,expire} from "./timers.ts";
import {tr} from "./i18n.ts";

type Send=(url:URL,method:string,body?:Bytes,headers?:Record<string,string>,cleanup?:boolean)=>Promise<Reply>;
export type Transport=(user:string,password:string)=>Send & {mobile?:MobileRequests};
const maxResponse=8*1024*1024;
const timeout=30000;

// Only desktop connections may load Node modules.
export const desktopTransport:Transport=(user,password)=>{
  let auth:Record<string,string>|undefined;
  let client:Promise<typeof import("node:http")|typeof import("node:https")>|undefined;
  return async(url,method,body,headers)=>{
    // Each connection is confined to one validated root and protocol.
    if(!client){
      const {Platform}=await import("obsidian");
      if(Platform.isDesktop){
        auth=user?{Authorization:"Basic "+Buffer.from(user+":"+password).toString("base64")}:{};
        client=url.protocol==="https:"?import("node:https"):import("node:http");
      }else throw Error(tr("服务器请求失败"));
    }
    const http=await client;
    return new Promise<Reply>((resolve,reject)=>{
      const req=http.request(url,{method,headers:{...auth,...headers,
        "Cache-Control":"no-cache","Content-Length":String(body?.length??0)}},res=>{
        const chunks:Buffer[]=[];
        let n=0;
        res.on("error",reject);
        res.on("data",(chunk:Buffer)=>{
          n+=chunk.length;
          if(n>maxResponse) res.destroy(Error(tr("服务器响应过大")));
          else chunks.push(chunk);
        });
        res.on("end",()=>resolve({status:res.statusCode??0,etag:res.headers.etag,bytes:new Uint8Array(Buffer.concat(chunks))}));
      });
      req.setTimeout(timeout,()=>req.destroy(Error(tr("服务器连接超时"))));
      req.on("error",reject);
      req.end(body);
    });
  };
};

// requestUrl has no cancellation. Only the caller's wait expires. The native
// promise stays inside the request gate and transfer lane until it settles.
export type MobileOwner={network?:symbol};
class MobileRequests {
  private owner:MobileOwner;
  private id=Symbol();
  onTimeout?:(error:Error)=>void;
  readbackHeaders?:(url:URL)=>Promise<Record<string,string>>;
  private callers=new Set<(error:Error)=>void>();
  private requests=new Set<Promise<unknown>>();
  stopped?:Error;
  uncertain=false;
  constructor(owner:MobileOwner){this.owner=owner}

  expire(){
    if(this.stopped)return;
    this.stopped=Error(tr("服务器连接超时，请等待请求结束后再重试，勿删除远端标记"));
    this.onTimeout?.(this.stopped);
    for(const reject of this.callers)reject(this.stopped);
  }

  wait<T>(work:()=>Promise<T>,exclusive=false):Promise<T>{
    if(this.stopped)return Promise.reject(this.stopped);
    // The vault survives a plugin reload. A new connection must not start
    // another pool while this one is still using its native request slots.
    if(this.owner.network&&this.owner.network!==this.id)
      return Promise.reject(Error(tr("仍有同步请求未结束，请稍后重试")));
    this.owner.network=this.id;
    return new Promise<T>((resolve,reject)=>{
      this.callers.add(reject);
      const job=Promise.resolve().then(work);
      // The surrounding exclusive operation must not wait for itself.
      if(!exclusive)this.requests.add(job);
      job.finally(()=>{
        this.requests.delete(job);
        this.callers.delete(reject);
        if(!this.callers.size)this.owner.network=undefined;
      }).then(resolve,reject);
    });
  }
  async drain(){
    await Promise.allSettled([...this.requests]);
    return !this.uncertain;
  }
}

export function mobileTransport(request:typeof requestUrl,owner:MobileOwner={}):Transport{
  return (user,password)=>{
    const mobile=new MobileRequests(owner);
    const auth:Record<string,string>={};
    if(user){
      let binary="";
      for(const byte of utf8(user+":"+password))binary+=String.fromCharCode(byte);
      auth.Authorization="Basic "+btoa(binary);
    }
    // Readback of an immutable create can confirm a lost acknowledgement.
    // This evidence permits unlock only. Never continue a failed publication.
    async function matches(url:URL,body:Bytes){
      try{
        const headers=await mobile.readbackHeaders?.(url)??auth;
        if(mobile.stopped)return false;
        const read=await request({url:url.href,method:"GET",throw:false,
          headers:{...headers,"Cache-Control":"no-cache"}});
        if(read.status!==200||read.arrayBuffer.byteLength!==body.length||body.length>maxResponse)return false;
        const bytes=new Uint8Array(read.arrayBuffer);
        return body.every((b,i)=>bytes[i]===b);
      }catch{return false}
    }

    const send:Send=async(url,method,body,headers,cleanup)=>{
      if(mobile.stopped&&!cleanup)throw mobile.stopped;
      const data=body&&(body.byteOffset===0&&body.byteLength===body.buffer.byteLength?
        body.buffer:body.buffer.slice(body.byteOffset,body.byteOffset+body.byteLength));
      const started=Date.now();
      const timer=expire(()=>mobile.expire(),timeout);
      const options={url:url.href,method,throw:false,body:data,
        headers:{...auth,...headers,"Cache-Control":"no-cache"}};
      try{
        let response;
        try{response=await request(options)}
        catch(error){
          const timedOut=/timed? ?out|超时/i.test(String(error))||Date.now()-started>=timeout;
          if(method==="PUT"||method==="DELETE"){
            const confirmed=!timedOut&&!mobile.stopped&&method==="PUT"&&
              headers?.["If-None-Match"]==="*"&&body&&await matches(url,body);
            if(!confirmed)mobile.uncertain=true;
          }
          throw Error(timedOut?tr("服务器连接超时"):tr("服务器请求失败"));
        }
        // WebView timers can freeze while the native request keeps running.
        if(Date.now()-started>=timeout)mobile.expire();
        // Accepted (202) and gateway failures do not establish that a write
        // has finished. Keep the marker rather than guessing from its age.
        const status=response?.status;
        if((method==="PUT"||method==="DELETE")&&
           (!Number.isInteger(status)||status<200||status===202||status===408||status>=500))mobile.uncertain=true;
        const bytes=response.arrayBuffer;
        if(!bytes||typeof bytes.byteLength!=="number")throw Error(tr("服务器请求失败"));
        if(bytes.byteLength>maxResponse)throw Error(tr("服务器响应过大"));
        const etag=Object.entries(response.headers).find(([key])=>key.toLowerCase()==="etag")?.[1];
        return {status,etag,bytes:new Uint8Array(bytes)};
      }finally{cancel(timer)}
    };
    return Object.assign(send,{mobile});
  };
}
