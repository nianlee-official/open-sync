import type {Reply} from "./dav.ts";

export type Limits={upload:number,download:number};
export const maximum:Limits={upload:8,download:12};
export const initial:Limits={upload:3,download:4};
const clock=()=>globalThis.performance?.now()??Date.now();
const pressure=()=>{
  const heap=(globalThis.performance as (Performance & {memory?:{usedJSHeapSize:number,jsHeapSizeLimit:number}})|undefined)?.memory;
  return !!heap&&heap.usedJSHeapSize>0.8*heap.jsHeapSizeLimit;
};

// Measure active transfer time only. Disk reads and gaps between syncs are idle.
export class Lane {
  readonly cap:number;
  private width:number;
  private active=0;
  private waiting:(()=>void)[]=[];
  private stopped?:Error;
  private start=0;
  private elapsed=0;
  private bytes=0;
  private latency=0;
  private count=0;
  private saturated=false;
  private baseline?:{rate:number,ms:number,size:number};
  private bestRate=0;
  private stable=0;
  recommended:number;
  private label:string;
  private reason="";
  private limited=false;
  takeDiagnostic(){
    const msg=[this.reason,this.limited?"堆内存压力限流至 2":""].filter(Boolean).join("，");
    this.reason="";this.limited=false;
    return msg?this.label+msg:"";
  }
  constructor(direction:keyof Limits,limit?:number,saved?:number){
    this.label=direction==="upload"?"上传":"下载";
    this.cap=Number.isInteger(limit)?Math.max(1,Math.min(maximum[direction],limit!)):maximum[direction];
    this.width=this.recommended=Math.min(this.cap,Number.isInteger(saved)&&saved!>0?saved!:initial[direction]);
  }
  get limit(){
    if(this.width>2&&pressure()){this.limited=true;return 2}
    return this.width;
  }
  private reset(){
    this.elapsed=this.bytes=this.latency=this.count=0;
    this.saturated=false;
  }
  private adjust(){
    if(!this.saturated||this.count<this.width||this.elapsed<1)return;
    const rate=this.bytes/this.elapsed,ms=this.latency/this.count,size=this.bytes/this.count;
    const prev=this.baseline;
    this.reset();
    if(pressure()||!size)return;
    const comparable=prev&&size>=prev.size*0.5&&size<=prev.size*2;
    if(!comparable){this.bestRate=0;this.stable=0}
    if(comparable&&(ms>prev.ms*1.7+10||rate<prev.rate*0.7&&ms>prev.ms*1.25)){
      this.width=Math.max(1,this.width-1);
      this.reason="延迟增加，并发调整为 "+this.width;
      this.recommended=Math.min(this.width,this.recommended);
      this.bestRate=0;
      this.baseline=undefined;
      this.stable=0;
      return;
    }
    if(rate>this.bestRate*1.03){
      this.bestRate=rate;
      this.recommended=this.width;
    }
    // Probe one more slot initially, on improvement, or after a long plateau.
    if(!comparable||rate>prev.rate*1.05||++this.stable>=6){
      this.width=Math.min(this.cap,this.width+1);
      this.stable=0;
    }
    this.baseline={rate,ms,size};
  }
  private wake(){
    while(this.waiting.length&&(this.stopped||this.active<this.limit))this.waiting.shift()!();
  }
  abort(error:Error,congestion:boolean){
    if(this.stopped)return;
    this.stopped=error;
    if(congestion){
      this.recommended=this.width=Math.max(1,Math.floor(this.width/2));
      this.reason=(error.message.match(/HTTP \d{3}/)?.[0]??(/超时|ETIMEDOUT/.test(error.message)?"超时":"网络异常"))+"，并发调整为 "+this.width;
    }
    this.wake();
  }
  async transfer(request:()=>Promise<Reply>,sent?:number,allowMissing=false){
    await new Promise<void>((resolve,reject)=>{
      this.waiting.push(()=>{
        if(this.stopped){reject(this.stopped);return}
        if(this.active===0)this.start=clock();
        this.active++;
        if(this.active>=this.width)this.saturated=true;
        resolve();
      });
      this.wake();
    });
    const began=clock();
    try{
      if(this.stopped)throw this.stopped;
      const reply=await request();
      if(allowMissing&&reply.status===404)return reply;
      if(reply.status>=400&&reply.status!==412){
        const busy=[408,429,503,504].includes(reply.status);
        this.abort(Error("WebDAV HTTP "+reply.status),busy);
      }else if(!this.stopped&&reply.status!==412){
        const now=clock();
        this.elapsed+=now-this.start;
        this.start=now;
        this.latency+=now-began;
        this.bytes+=sent??reply.bytes.length;
        this.count++;
        this.adjust();
      }
      return reply;
    }catch(e){
      this.abort(e instanceof Error?e:Error(String(e)),true);
      throw e;
    }finally{
      this.active--;
      if(!this.active&&!this.waiting.length&&!this.saturated)this.reset();
      this.wake();
    }
  }
}
