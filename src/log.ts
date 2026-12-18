import {tr} from "./i18n.ts";
import {Modal,Setting,type App,type Vault} from "obsidian";

export function retention(value?:number){
  return value!==undefined&&Number.isInteger(value)&&value>=1&&value<=5000?value:500;
}
export function logPath(vault:Vault){
  return vault.configDir+"/plugins/remote-sync/sync.log";
}
export async function readLog(vault:Vault){
  const path=logPath(vault);
  if(!await vault.adapter.exists(path))return [];
  return (await vault.adapter.read(path)).split(/\r?\n/).filter(Boolean);
}
const cache=new WeakMap<Vault,{path:string,mtime:number,size:number,lines:string[]}>();
export async function saveLog(vault:Vault,lines:string[],limit:number,check:()=>void,replace?:string){
  const path=logPath(vault);
  const saved=cache.get(vault);
  const stat=saved&&await vault.adapter.stat(path);
  const previous=lines.length>=limit?[]:
    saved&&stat&&path===saved.path&&stat.mtime===saved.mtime&&stat.size===saved.size
      ?saved.lines:await readLog(vault);
  const offset=replace&&previous[0]===replace?1:0;
  const kept=lines.slice(0,limit).concat(previous.slice(offset,offset+Math.max(0,limit-lines.length)));
  check();
  cache.delete(vault);
  await vault.adapter.write(path,kept.length?kept.join("\n")+"\n":"");
  const after=await vault.adapter.stat(path);
  if(after)cache.set(vault,{path,mtime:after.mtime,size:after.size,lines:kept});
}

export class SyncReport{
  issues:string[]=[];
  transfers:string[]=[];
  private notes=new Set<string>();
  note(reason:string){this.notes.add(reason)}
  start=Date.now();
  detail=(kind:string,path:string,reason="")=>{
    const line=kind+"  "+path.replace(/[\x00-\x1f\u2028\u2029]/g,"�")+(reason?"  ·  "+reason:"");
    (kind===tr("冲突")||kind===tr("跳过")?this.issues:this.transfers).push(line);
  };
  finish(mode:string,result:string){
    if(this.notes.size)result+=" · "+[...this.notes].join(tr("，"));
    const stamp=new Date().toISOString()+"  ";
    return [mode+"  "+result+"  "+(Date.now()-this.start)+" ms",...this.issues,...this.transfers]
      .map(line=>stamp+line);
  }
}

export function showLog(app:App,title:string,lines:string[]){
  const dialog=new Modal(app);
  dialog.titleEl.setText(title);
  const el=dialog.contentEl;
  let filtered=lines,page=0;
  const controls=new Setting(el);
  const box=el.createEl("div");
  box.style.cssText="white-space:pre-wrap;overflow-wrap:anywhere;max-height:55vh;overflow:auto;user-select:text;font-size:var(--font-ui-small)";
  const draw=()=>{
    controls.setName(filtered.length+tr(" 条 · ")+(page+1)+"/"+Math.max(1,Math.ceil(filtered.length/100)));
    box.setText(filtered.slice(page*100,page*100+100).join("\n\n")||tr("暂无记录"));
    box.scrollTop=0;
  };
  controls.addSearch(s=>s.setPlaceholder(tr("文件名、跳过、冲突…")).onChange(value=>{
    const key=value.trim().toLowerCase();
    filtered=lines.filter(line=>line.toLowerCase().includes(key));
    page=0;draw();
  })).addButton(b=>b.setButtonText(tr("上一页")).onClick(()=>{if(page){page--;draw()}}))
    .addButton(b=>b.setButtonText(tr("下一页")).onClick(()=>{if((page+1)*100<filtered.length){page++;draw()}}));
  draw();
  dialog.open();
}
