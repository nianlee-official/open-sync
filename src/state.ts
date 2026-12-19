import type {Profile} from "./adaptive.ts";
import type {Config} from "./server.ts";
import {record,array,hashes,hash,integer} from "./validation.ts";

export type State={orphans?:string[],maintenance?:{checked:number,pending:boolean},logLimit?:number,config:Config,base:[string,string][],tips:string[],profiles?:Record<string,Profile>};

function isConfig(c:unknown):c is Config{
  if(!record(c)||typeof c.url!=="string"||typeof c.user!=="string"||
      typeof c.remote!=="string"||!c.remote||typeof c.auto!=="boolean")return false;
  const limits=c.limits;
  return (c.backend===undefined||c.backend==="webdav"||c.backend==="s3")&&
    (c.addressingStyle===undefined||c.addressingStyle==="path"||c.addressingStyle==="virtual-hosted")&&
    (c.bucket===undefined||typeof c.bucket==="string")&&(c.region===undefined||typeof c.region==="string")&&
    (c.intervalMinutes===undefined||integer(c.intervalMinutes))&&
    (limits===undefined||(record(limits)&&integer(limits.upload)&&integer(limits.download)));
}

export function isState(value:unknown):value is State{
  if(!record(value)||value.schema!==1||!isConfig(value.config))return false;
  const {base,tips,orphans,maintenance,logLimit,profiles}=value;
  return array(base)&&base.every(pair=>array(pair)&&pair.length===2&&typeof pair[0]==="string"&&hash(pair[1]))&&
    hashes(tips)&&(orphans===undefined||hashes(orphans))&&(logLimit===undefined||integer(logLimit))&&
    (maintenance===undefined||(record(maintenance)&&typeof maintenance.pending==="boolean"&&
      integer(maintenance.checked)&&maintenance.checked>=-1))&&
    (profiles===undefined||(record(profiles)&&Object.values(profiles).every(p=>record(p)&&
      integer(p.upload)&&integer(p.download)&&(p.requests===undefined||integer(p.requests)))));
}
