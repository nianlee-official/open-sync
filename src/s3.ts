import {digest,hex,textOf,utf8,type Bytes,type Request} from "./dav.ts";
import {tr} from "./i18n.ts";
import type {Transport} from "./transport.ts";

const encode=(s:string)=>encodeURIComponent(s).replace(/[!'()*]/g,c=>"%"+c.charCodeAt(0).toString(16).toUpperCase());
const sha=(s:string)=>digest(utf8(s));
async function hmac(key:Bytes,value:string){
  const k=await crypto.subtle.importKey("raw",key,{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC",k,utf8(value)));
}

export type AddressingStyle="path"|"virtual-hosted";

// Decode each segment independently so an encoded slash never changes the
// directory structure. Use the same spelling for repository IDs and SigV4.
function canonicalPath(path:string){
  try{return path.split("/").map(segment=>encode(decodeURIComponent(segment))).join("/")}
  catch{throw Error(tr("S3 地址的路径编码无效"))}
}

export function bucketRoot(endpoint:URL,style:AddressingStyle|undefined,bucket:string|undefined){
  if(typeof bucket!=="string"||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(bucket)||bucket.includes("..")||bucket.endsWith("."))
    throw Error(tr("请填写有效的存储桶名称"));
  const root=new URL(endpoint.href);
  if(style==="path")root.pathname+=bucket+"/";
  else if(style==="virtual-hosted"){
    if(root.hostname.startsWith("[")||/^\d+(\.\d+){3}$/.test(root.hostname)||
       !bucket.split(".").every(label=>/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)))
      throw Error(tr("虚拟主机模式需要域名端点和符合 DNS 规则的桶名"));
    root.hostname=bucket+"."+root.hostname;
  }else throw Error(tr("无效的 S3 寻址方式"));
  root.pathname=canonicalPath(root.pathname);
  return root.href;
}

export function s3Transport(send:ReturnType<Transport>,region:string,id:string,secret:string):ReturnType<Transport>{
  let cached:{day:string,key:Promise<Bytes>}|undefined;
  async function derive(day:string){
    const date=await hmac(utf8("AWS4"+secret),day);
    return hmac(await hmac(await hmac(date,region),"s3"),"aws4_request");
  }
  async function sign(url:URL,method:string,body?:Bytes){
    const time=new Date().toISOString().replace(/[:-]|\.\d{3}/g,"");
    const day=time.slice(0,8),scope=day+"/"+region+"/s3/aws4_request";
    if(cached?.day!==day)cached={day,key:derive(day)};
    const key=cached.key;
    url.pathname=canonicalPath(url.pathname);
    const hash=await digest(body??new Uint8Array());
    const signed="host;x-amz-content-sha256;x-amz-date";
    const fields="host:"+url.host+"\nx-amz-content-sha256:"+hash+"\nx-amz-date:"+time+"\n";
    const canonical=[method,url.pathname,url.search.slice(1),fields,signed,hash].join("\n");
    const value=["AWS4-HMAC-SHA256",time,scope,await sha(canonical)].join("\n");
    const signature=hex(await hmac(await key,value));
    return {"x-amz-date":time,"x-amz-content-sha256":hash,
      Authorization:"AWS4-HMAC-SHA256 Credential="+id+"/"+scope+", SignedHeaders="+signed+", Signature="+signature};
  }
  const signedSend:ReturnType<Transport>=async(url,method,body,headers,cleanup)=>
    send(url,method,body,{...headers,...await sign(url,method,body)},cleanup);
  // A lost PUT acknowledgement needs a new signature for the verification GET.
  if(send.mobile){
    signedSend.mobile=send.mobile;
    send.mobile.readbackHeaders=url=>sign(url,"GET");
  }
  return signedSend;
}

type Entry={name:string,size:number,tag:string};
export async function listS3(send:Request,path:string,allowed:(name:string,folder:boolean)=>boolean,
  validator:(etag:string|undefined,size:number)=>string){
  const prefix=decodeURIComponent(path),entries:Entry[]=[];
  const tokens=new Set<string>(),names=new Set<string>();
  let token="";
  const invalid=()=>Error(tr("无效的 S3 列表响应"));
  do{
    // Keep the encoded query in SigV4 sort order, including opaque pagination tokens.
    const query=(token?"continuation-token="+encode(token)+"&":"")+"delimiter=%2F&list-type=2&prefix="+encode(prefix);
    const reply=await send("GET","?"+query);
    if(reply.status!==200)throw Error("S3 ListObjectsV2 HTTP "+reply.status+tr("，请核对目录和认证"));
    const doc=new DOMParser().parseFromString(textOf(reply.bytes),"application/xml");
    const root=doc.documentElement;
    if(root.localName!=="ListBucketResult"||doc.getElementsByTagName("parsererror").length)throw invalid();
    const children=(e:Element,name:string)=>Array.from(e.childNodes).filter((n):n is Element=>
      n.nodeType===1&&(n as Element).localName===name);
    const field=(e:Element,name:string)=>{
      const nodes=children(e,name);
      if(nodes.length!==1)throw invalid();
      return nodes[0]!.textContent??"";
    };
    if(field(root,"Prefix")!==prefix||field(root,"Delimiter")!=="/")throw invalid();
    const decimal=(item:Element,name:string)=>{
      const raw=field(item,name);
      if(!/^[0-9]+$/.test(raw)||!Number.isSafeInteger(Number(raw)))throw invalid();
      return Number(raw);
    };
    // Count the entire page, including the prefix placeholder, before filtering.
    const objects=children(root,"Contents"),folders=children(root,"CommonPrefixes");
    if(decimal(root,"KeyCount")!==objects.length+folders.length)throw invalid();
    for(const [folder,items] of [[false,objects],[true,folders]] as const){
      for(const item of items){
        const full=field(item,folder?"Prefix":"Key");
        const size=folder?0:decimal(item,"Size");
        if(!full.startsWith(prefix)||folder&&!full.endsWith("/"))throw invalid();
        if(!folder&&full===prefix&&size===0)continue;
        const name=full.slice(prefix.length,folder?-1:undefined);
        if(!allowed(name,folder))throw Error(tr("远程同步目录包含非同步项目：")+full+tr("。请移出该项目或改用独立目录。"));
        if(names.has(name))throw invalid();
        names.add(name);
        entries.push({name,size,tag:folder?"":validator(field(item,"ETag"),size)});
      }
    }
    const more=field(root,"IsTruncated");
    if(more==="false"){
      if(children(root,"NextContinuationToken").length)throw invalid();
      break;
    }
    token=field(root,"NextContinuationToken");
    if(more!=="true"||!token||tokens.has(token))throw invalid();
    tokens.add(token);
  }while(token);
  return entries;
}
