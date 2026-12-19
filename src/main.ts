import {tr,setLanguage} from "./i18n.ts";
import {mobileTransport,type MobileOwner} from "./transport.ts";
import {Platform,requestUrl,getLanguage,Modal,Plugin,PluginSettingTab,Notice,Setting,TFile} from "obsidian";
import {SyncReport,readLog,saveLog,retention,showLog} from "./log.ts";
import {digest,utf8} from "./dav.ts";
import {maximum,initial,type Limits,type Profile} from "./adaptive.ts";
import {BulkDelete,planLocal,signature,uploadBatches} from "./local.ts";
import {expire,cancel} from "./timers.ts";
import {validPath,type History} from "./history.ts";
import {MAX_FILE} from "./blocks.ts";
import {connect,validate,type Config} from "./server.ts";
import {reclaim,type Preview} from "./reclaim.ts";

const mobile=Platform?.isMobile===true;
const defaults:Config={url:"",user:"",remote:"",auto:false};
const defaultInterval=5;
const validInterval=(minutes:number)=>Number.isInteger(minutes)&&minutes>=1&&minutes<=1440;
class RemoteChanged extends Error{}
const lifecycle=Symbol.for("remote-sync.lifecycle");
type Warm={timer:ReturnType<typeof expire>,target:string,data:ReturnType<History["seed"]>,tags:Map<string,string>};
type Owner=MobileOwner & {warm?:Warm,active?:Sync,pending?:Promise<void>};
const isProtected=(vault:Plugin["app"]["vault"],path:string)=>
  (path.toLowerCase()+"/").startsWith(vault.configDir.toLowerCase()+"/");
type State={orphans?:string[],maintenance?:{checked:number,pending:boolean},logLimit?:number,config:Config,base:[string,string][],tips:string[],profiles?:Record<string,Profile>};
// SecretStorage limits the entire ID, including the prefix, to 64 characters.
const secret=async(c:Config)=>"webdav-"+(await digest(utf8(JSON.stringify([validate(c),c.user])))).slice(0,56);
const message=(e:unknown)=>e instanceof Error?e.message:String(e);

export default class Sync extends Plugin {
  state:State={config:defaults,base:[],tips:[]};
  latest:string[]=[];
  get logLimit(){return retention(this.state.logLimit)}
  async details(history=false){
    try{
      const lines=!history&&this.latest.length?this.latest:await readLog(this.app.vault);
      showLog(this.app,!history&&this.latest.length?tr("最近一次同步详情"):tr("同步日志"),lines);
    }catch{new Notice(tr("无法读取本地同步日志"))}
  }
  private async writeLog(lines:string[],replace?:string){
    const pending=saveLog(this.app.vault,lines,this.logLimit,()=>this.check(),replace);
    this.owner.pending=pending.catch(()=>{});
    await pending;
  }
  private operation?:Promise<void>;
  private finish?:()=>void;
  get busy(){return !!this.operation}
  private end(){
    this.finish?.();
    this.finish=this.operation=undefined;
  }
  private cleaning?:Promise<void>;
  stopped=false;
  private quitting=false;
  private layoutReady=false;
  private hidden=false;
  private resuming=false;
  private autoTimer?:number;
  private quitSync?:Promise<void>;
  clean=new Map<string,string>();
  revision=0;
  private changed=new WeakMap<TFile,number>();
  private conflicts=new Map<string,string>();
  lastScan=0;
  private watchIssue=false;
  server?:ReturnType<typeof connect>;
  private profileKey="";
  private session?:{key:string,password:string};
  private get dataPath(){return (this.manifest.dir??this.app.vault.configDir+"/plugins/"+this.manifest.id)+"/data.json"}
  private encryptedStorage(){
    try{
      const storage=this.app.secretStorage as (typeof this.app.secretStorage & {isEncryptionAvailable?:()=>boolean})|undefined;
      if(storage?.isEncryptionAvailable?.()===true&&typeof storage.getSecret==="function"&&
          typeof storage.setSecret==="function")return storage;
    }catch{/* Some hosts cannot query the system key store. */}
  }
  private rememberPassword(key:string,password:string){
    const storage=this.encryptedStorage();
    if(storage){
      try{
        // Check read access before writing and verify the stored value afterwards.
        storage.getSecret(key);
        storage.setSecret(key,password);
        if(storage.getSecret(key)===password)return;
      }catch{/* Never expose a native storage error or write a plaintext fallback. */}
    }
    return {key,password};
  }
  private owner:Owner={};
  async onload(){
    setLanguage(getLanguage?.()??"zh");
    if(mobile&&(typeof document==="undefined"||typeof window==="undefined"||
        typeof window.setInterval!=="function"||typeof window.clearInterval!=="function"||
        !globalThis.crypto?.subtle?.digest||!globalThis.crypto.getRandomValues||
        typeof TextEncoder==="undefined"||typeof TextDecoder==="undefined"||typeof DOMParser==="undefined"||
        typeof requestUrl!=="function"||typeof btoa!=="function"||typeof setTimeout!=="function"||typeof clearTimeout!=="function"))
      throw Error(tr("移动环境缺少同步所需的接口"));
    this.manifest.description=tr("通过 WebDAV 双向同步笔记和附件。");
    // The vault survives module reloads. Drain a save that already entered Obsidian.
    const host=this.app.vault as typeof this.app.vault & {[lifecycle]?:Owner};
    this.owner=host[lifecycle]??={};
    this.owner.active=this;
    await this.owner.pending;
    if(!this.alive())return;
    const adapter=this.app.vault.adapter;
    let saved;
    try{
      if(await adapter.stat(this.dataPath)){
        saved=JSON.parse(await adapter.read(this.dataPath));
        if(!saved||typeof saved!=="object")throw Error();
      }
    }catch{throw Error(tr("读取或解析 Remote Sync 同步状态失败，已停止加载以保护同步基准"))}
    if(!this.alive())return;
    this.state.config={...defaults,remote:this.app.vault.getName().normalize("NFC")};
    if(saved?.schema===1&&saved.config?.url===""&&saved.logLimit){
      this.state.logLimit=retention(saved.logLimit);
    }else if(saved!=null&&saved.schema===1&&saved.config?.remote&&
      (saved.orphans===undefined||(Array.isArray(saved.orphans)&&saved.orphans.every((h:unknown)=>typeof h==="string"&&/^[a-f0-9]{64}$/.test(h))))&&
      Array.isArray(saved.base)&&Array.isArray(saved.tips)&&
      (saved.maintenance===undefined||(typeof saved.maintenance?.pending==="boolean"&&
        Number.isSafeInteger(saved.maintenance.checked)&&saved.maintenance.checked>=-1))){
      this.state=saved;
      this.profileKey=await secret(this.state.config);
    }else if(saved!=null)new Notice(tr("不支持此配置版本，已停用同步。请核对同步范围后重新配置。"),12000);
    if(!this.alive())return;
    if(typeof window!=="undefined")this.registerDomEvent(window,"ohsidian-vault-permission-denied" as keyof WindowEventMap,()=>{
      this.clean.clear();this.watchIssue=true;
    });
    const invalidate=(f:{path:string},old?:string)=>{
      this.revision++;
      if(f instanceof TFile)this.changed.set(f,this.revision);
      this.clean.delete(f.path);
      if(old)this.clean.delete(old);
      if(!(f instanceof TFile))this.clean.clear();
    };
    const vault=this.app.vault;
    this.registerEvent(vault.on("modify",invalidate));
    this.registerEvent(vault.on("create",invalidate));
    this.registerEvent(vault.on("delete",invalidate));
    this.registerEvent(vault.on("rename",invalidate));
    this.addSettingTab(new Panel(this));
    this.addCommand({id:"sync-log",name:tr("查看同步日志"),callback:()=>this.details(true)});
    this.addCommand({id:"sync",name:tr("立即同步"),callback:()=>this.run()});
    this.addCommand({id:"full-sync",name:tr("全量同步"),callback:()=>this.run(false,true)});
    this.addCommand({id:"resolve-current",name:tr("覆盖当前文件到远端"),callback:()=>{
      const file=this.app.workspace.getActiveFile();
      if(!file||!this.conflicts.has(file.path)){new Notice(tr("请先同步，再打开有冲突的原文件。"));return}
      const dialog=new Modal(this.app);
      const signature=this.conflicts.get(file.path)!;
      const path=file.path;
      dialog.titleEl.setText(tr("用本地文件覆盖远端？"));
      if(/^(case:)?missing:/.test(signature))dialog.contentEl.createEl("p",{text:tr("迟到版本缺少数据块。确认后将用本地完整文件替代缺失版本，请先核对原设备或备份。")});
      if(signature.startsWith("case:"))dialog.contentEl.createEl("p",{text:tr("远程将只保留当前文件名的大小写。请先合并所有版本，其他设备的本地文件不会自动改名。")});
      dialog.contentEl.createEl("p",{text:tr("将用本机已保存的「")+path+tr("」覆盖远端版本。远端独有的内容会丢失，插件不会保留副本。")});
      new Setting(dialog.contentEl).addButton(b=>b.setButtonText(tr("确认覆盖远端")).setCta().onClick(async()=>{
        dialog.close();
        try{
          if(file.path!==path||this.conflicts.get(path)!==signature)throw Error(tr("冲突状态已变化，请重新同步"));
          await this.resolveFile(file);new Notice(tr("已用本地文件覆盖远端"));
        }catch(e){new Notice(message(e),10000)}
      }));
      dialog.open();
    }});
    this.addRibbonIcon("refresh-cw",tr("Remote Sync · 立即同步"),()=>this.run());
    if(mobile){
      this.hidden=document.hidden;
      this.registerDomEvent(document,"visibilitychange",()=>{
        if(!this.alive()||this.hidden===document.hidden)return;
        this.hidden=document.hidden;
        this.scheduleAutoSync();
        if(this.hidden)return;
        // Files may have changed while the host suspended vault events.
        this.revision++;
        this.clean.clear();
        this.lastScan=0;
        if(this.layoutReady&&this.autoConfigured())void this.resumeSync();
      });
    }else this.registerEvent(this.app.workspace.on("quit",(tasks)=>{
      if(!this.autoConfigured())return;
      this.quitting=true;
      if(!this.layoutReady)return;
      tasks.add(()=>this.quitSync??=this.syncBeforeQuit());
    }));
    this.app.workspace.onLayoutReady(()=>{
      if(!this.alive()||this.layoutReady)return;
      this.layoutReady=true;
      this.scheduleAutoSync();
      this.autoSync();
    });
  }
  onunload(){
    this.stopAutoTimer();
    this.session=undefined;
    this.stopped=true;
    const owner=this.owner;
    const server=this.server;
    this.server=undefined;
    if(owner.active!==this)return;
    owner.active=undefined;
    const data=!this.busy&&!this.unverified&&server?.history.handoff();
    if(data&&server){
      const tags=server.validators;
      const timer=expire(()=>{if(owner.warm?.timer===timer)owner.warm=undefined},30000);
      timer.unref?.();
      owner.warm={target:this.target(),data,tags,timer};
    }
  }
  private target(){return JSON.stringify([this.profileKey,this.state.config.remote])}
  private autoConfigured(){return this.state.config.auto&&!!this.state.config.url}
  private async resumeSync(){
    if(this.resuming)return;
    this.resuming=true;
    try{
      // The operation may hand off to maintenance before it releases the vault.
      while(this.operation&&this.alive()&&!this.hidden)await this.operation;
      this.autoSync();
    }finally{this.resuming=false}
  }
  private autoSync(){
    if(!this.alive()||this.hidden||!this.autoConfigured()||this.busy||this.quitting)return;
    if(mobile&&this.state.config.user&&!this.savedPassword(this.profileKey))return;
    void this.run(true);
  }
  private stopAutoTimer(){
    if(this.autoTimer!==undefined)window.clearInterval(this.autoTimer);
    this.autoTimer=undefined;
  }
  private scheduleAutoSync(){
    this.stopAutoTimer();
    if(this.hidden||!this.layoutReady||this.quitting||!this.autoConfigured())return;
    const minutes=this.state.config.intervalMinutes??defaultInterval;
    if(validInterval(minutes))this.autoTimer=window.setInterval(()=>this.autoSync(),minutes*60000);
  }
  private async syncBeforeQuit(){
    let expired=false;
    let timer:ReturnType<typeof expire>;
    const timeout=new Promise<void>(resolve=>{
      timer=expire(()=>{expired=true;resolve()},15000);
    });
    const sync=async()=>{
      while(this.operation&&this.alive()&&!expired)await this.operation;
      if(expired||!this.alive()||!this.layoutReady||!this.autoConfigured())return;
      const config=this.state.config;
      if(config.user&&!await this.hasPassword(config))return;
      if(!expired)await this.run(true);
    };
    try{await Promise.race([sync(),timeout])}
    finally{cancel(timer!)}
  }
  private alive(){return !this.stopped&&this.owner.active===this}
  check(){if(!this.alive())throw Error(tr("插件已关闭"))}
  private begin(){
    this.check();
    if(this.busy)throw Error(tr("请等待当前操作完成"));
    this.operation=new Promise<void>(resolve=>this.finish=resolve);
  }
  private unverified=false;
  private async store(data:State&{schema:number}){
    this.check();
    // Plugin.saveData requests explicit mtime and the host can swallow write failures.
    const adapter=this.app.vault.adapter,path=this.dataPath;
    const content=JSON.stringify(data);
    const pending=(async()=>{
      this.unverified=true;
      await adapter.write(path,content);
      if(await adapter.read(path)!==content)throw Error(tr("读回内容不一致"));
      this.unverified=false;
    })().catch(error=>{throw Error(tr("同步状态保存或校验失败：")+message(error))});
    this.owner.pending=pending.catch(()=>{});
    await pending;
    this.check();
  }
  private published=false;
  private replacedAttachment=false;
  private scheduleCleanup(flush:boolean){
    const view=this.server!.history.confirmedView();
    const prior=this.state.maintenance;
    const checked=Math.max(view.gcHeight,prior?.checked??0);
    const full=!!this.state.orphans?.length||prior?.checked===-1||(this.published&&view.seen.size-checked>=100);
    if(!full&&!prior?.pending)return;
    if(!full&&!flush&&!this.replacedAttachment&&!this.server!.history.cleanupDue())return;
    if(view.tips.length!==1||view.missing.size||view.conflicts.size||this.conflicts.size)return;
    this.begin();
    this.cleaning=this.cleanup(full?view.seen.size:checked,!full).finally(()=>{
      this.cleaning=undefined;
      this.end();
    });
  }
  private async cleanup(checked:number,incremental:boolean){
    let status=tr("自动回收推迟，将在下次回收时重试");
    try{
      const server=await this.login(this.state.config,"");
      this.check();
      if(!incremental){
        const intent={...this.state,schema:1,maintenance:{checked:-1,pending:true}};
        await this.store(intent);
        this.state=intent;
      }
      const result=await server.exclusive(true,()=>reclaim(server,this.state.tips,()=>this.check(),"automatic",undefined,true,incremental,this.server,this.state.orphans));
      const tips=result.count?server.history.confirmedView().tips:this.state.tips;
      const next={...this.state,schema:1,orphans:undefined,tips,maintenance:{checked,pending:false}};
      await this.store(next);
      this.state=next;
      if(result.count)this.server=server;
      status=result.count?tr("自动回收完成，清理 ")+result.count+tr(" 个旧对象，约 ")+(result.bytes/1024).toFixed(1)+" KiB"
        :tr("自动回收检查完成，无可清理对象");
    }catch(error){
      const reason=message(error);
      if(reason.includes(tr("其他设备")))status+=tr("（其他设备正在写入或回收）");
      else if(reason.includes(tr("变化")))status+=tr("（远程版本变化）");
      else status+=tr("（")+(reason.match(/HTTP\s+\d{3}\b/i)?.[0]??tr("未通过检查或操作中断"))+tr("）");
      // A partial deletion may have invalidated cached objects.
      this.server=undefined;
    }
    if(!this.alive())return;
    const summary=this.latest[0]!;
    this.latest[0]=summary+" · "+(incremental?tr("增量回收检查"):tr("全库历史检查"))+" · "+status;
    try{await this.writeLog([this.latest[0]],summary)}
    catch{if(this.alive())new Notice(tr("自动回收日志写入失败"))}
  }
  async collect(preview?:Preview){
    this.begin();
    try{
      const config=this.state.config;
      if(!config.url)throw Error(tr("请先保存 WebDAV 配置"));
      const target=JSON.stringify([await secret(config),config.remote]);
      if(preview&&preview.target!==target)throw Error(tr("服务器或账号或远程文件夹已变化，请重新扫描"));
      const server=await this.login(config,"");
      const scan=()=>reclaim(server,this.state.tips,()=>this.check(),target,preview);
      this.check();
      if(!preview){await server.inspect();this.check();return await scan()}
      this.server=undefined;
      return await server.exclusive(true,scan);
    }finally{this.end()}
  }
  private savedPassword(key:string){
    if(this.session?.key===key)return this.session.password;
    try{
      const value=this.encryptedStorage()?.getSecret(key);
      return typeof value==="string"?value:"";
    }catch{return ""}
  }
  async hasPassword(c:Config){
    try{return !!c.user&&!!this.savedPassword(await secret(c))}
    catch{return false}
  }
  async login(c:Config,password:string){
    const key=await secret(c);
    const pwd=c.user?(password||this.savedPassword(key)):"";
    if(c.user&&!pwd)throw Error(tr("请输入密码或应用专用密码"));
    return connect(c,pwd,this.state.profiles?.[key],mobile?mobileTransport(requestUrl,this.owner):undefined);
  }
  async testConnection(c:Config,password:string){
    this.begin();
    try{
      const server=await this.login(c,password);
      this.check();
      await server.open(false);
    }finally{this.end()}
  }
  async save(c:Config,password:string,logLimit=this.logLimit){
    if(!validInterval(c.intervalMinutes??defaultInterval))throw Error(tr("自动同步间隔请输入 1 到 1440 的整数（分钟）"));
    if(logLimit!==retention(logLimit))throw Error(tr("日志记录上限请输入 1 到 5000 的整数"));
    this.begin();
    try{
      const old=this.state.config;
      const key=await secret(c);
      this.check();
      if(c.user&&!password&&!this.savedPassword(key))throw Error(tr("请输入密码或应用专用密码"));
      const session=c.user&&password?this.rememberPassword(key,password):
        c.user&&this.session?.key===key?this.session:undefined;
      const same=old.url===c.url&&old.user===c.user&&old.remote===c.remote;
      const trimLog=logLimit<this.logLimit;
      const next={schema:1,orphans:same?this.state.orphans:undefined,maintenance:same?this.state.maintenance:undefined,logLimit,config:{...c},base:same?this.state.base:[],tips:same?this.state.tips:[],
        profiles:this.state.profiles};
      await this.store(next);
      this.profileKey=key;
      this.session=session;
      if(session)new Notice(tr("无法确认系统加密能力，密码仅在本次插件会话有效。重新加载后请重新输入。"),12000);
      this.state=next;
      if(old.auto!==c.auto||old.intervalMinutes!==c.intervalMinutes||old.url!==c.url)this.scheduleAutoSync();
      this.conflicts.clear();
      this.clean.clear();
      this.server=undefined;
      if(trimLog){
        try{await this.writeLog([])}
        catch{new Notice(tr("旧日志清理失败，下次写入日志时将重试"))}
      }
    }finally{this.end()}
  }
  async run(quiet=false,full=false,approval?:string){
    if(this.cleaning&&!quiet)await this.cleaning;
    if(this.busy||!this.alive())return;
    this.begin();
    this.published=false;
    this.replacedAttachment=false;
    const report=new SyncReport();
    let active=this.server;
    let completed=false,flush=full;
    let summary=tr("同步中止");
    try{
      const c=this.state.config;
      if(!c.url)throw Error(tr("请先在 Remote Sync 设置中配置服务器"));
      if(this.unverified)await this.store({...this.state,schema:1});
      if(!this.server||full||this.server.history.hasMissing()){
        const server=await this.login(c,"");
        this.check();
        this.server=server;
        if(!this.state.tips.length&&!this.state.base.length)await this.server.open();
      }
      this.check();
      active=this.server;
      const pass=async(reset:boolean,token?:string)=>this.sync(reset,report,token).catch(async error=>{
        if(!(error instanceof RemoteChanged))throw error;
        this.check();
        report.detail(tr("重试"),tr("同步期间有其他设备提交，已重新核对"));
        return this.sync(true,report,token);
      });
      const result=await pass(full,approval);
      // A concurrent marker may only have become visible after our PUT.
      // Bound the follow-up to avoid chasing a continuously active writer.
      if(this.published){
        for(let i=0;i<2;i++){
          this.check();
          const server=this.server!,history=server.history;
          const before=history.confirmedView(),after=await history.view(false,await server.markers());
          if(before===after&&after.tips.length===1)break;
          if(after.missing.size)break;
          const more=await pass(false);
          result.up+=more.up;
          result.down+=more.down;
          result.deleted+=more.deleted;
          result.skipped=Math.max(result.skipped,more.skipped);
          result.conflicts=more.conflicts;
          if(!this.server!.history.confirmedView().conflicts.size&&this.server!.history.confirmedView().tips.length===1)break;
        }
      }
      summary=tr("上传 ")+result.up+tr("，下载 ")+result.down+tr("，冲突 ")+result.conflicts+tr("，跳过 ")+result.skipped+
        (result.deleted?tr("，删除 ")+result.deleted:"");
      this.check();
      if(!quiet||result.deleted||result.up||result.down||result.conflicts||result.skipped)
        new Notice("Remote Sync "+summary+(report.issues.length?"\n"+(report.issues.find(line=>line.startsWith(tr("跳过")))??report.issues[0])+tr("\n可在命令面板查看同步日志"):""),10000);
      completed=!result.conflicts;
      flush ||= !result.up&&!result.down&&(!result.deleted||this.published);
      return result;
    }catch(e){
      if(!this.alive())return;
      if(e instanceof BulkDelete&&!quiet){
        const config=this.state.config;
        const dialog=new Modal(this.app);
        dialog.titleEl.setText(tr("确认删除远端 ")+e.paths.length+tr(" 个文件？"));
        dialog.contentEl.createEl("p",{text:tr("其他设备同步后也会删除未修改的对应文件。请确认本地目录可正常访问。插件不会保留副本。")});
        const list=dialog.contentEl.createEl("pre",{text:e.paths.join("\n")});
        list.style.maxHeight="35vh";
        list.style.overflow="auto";
        new Setting(dialog.contentEl).addButton(b=>b.setButtonText(tr("确认删除并同步")).setWarning().onClick(()=>{
          dialog.close();
          if(this.state.config!==config||this.busy){new Notice(tr("请重新同步并核对删除范围"));return}
          void this.run(false,true,e.token);
        }));
        dialog.open();
      }
      const code=message(e).match(/HTTP\s+\d{3}\b/i)?.[0];
      summary+=" · "+(this.unverified?tr("同步状态未通过写入校验"):code??tr("请检查同步错误通知及连接设置"));
      const server=this.server;
      this.server=undefined;
      if(server&&this.profileKey&&!this.unverified){
        const profiles={...this.state.profiles,[this.profileKey]:server.learned()};
        this.state.profiles=profiles;
        try{await this.store({...this.state,schema:1})}
        catch{new Notice(tr("同步状态写入失败，下次同步前将重新校验"))}
      }
      new Notice(tr("Remote Sync 同步中止：")+message(e),12000);
    }
    finally{
      try{
        if(this.alive()){
          if(active){
            for(const source of [active.upload,active.download,active]){
              const reason=source.takeDiagnostic();
              if(reason)report.note(reason);
            }
          }
          this.latest=report.finish(full?tr("全量同步"):quiet?tr("自动同步"):tr("手动同步"),summary);
          await this.writeLog(this.latest);
        }
      }catch{if(this.alive())new Notice(tr("同步日志写入失败，仍可查看本次同步详情"))}
      finally{
        this.end();
        if(completed&&this.alive()&&!this.hidden&&!this.quitting)this.scheduleCleanup(flush);
      }
    }
  }
  private async trackUploads(history:History,write:()=>Promise<void>){
    try{
      await write();
    }catch(error){
      // A failed publish can still have reached the server. Only GC may
      // decide whether these verified creations are actually unreachable.
      if(history.createdBlocks.size&&this.alive()){
        const orphans=[...new Set([...this.state.orphans??[],...history.createdBlocks])];
        this.state={...this.state,orphans};
        await this.store({...this.state,schema:1});
      }
      throw error;
    }finally{history.createdBlocks.clear()}
  }
  async resolveFile(file:TFile){
    const path=file.path,expected=this.conflicts.get(path);
    if(isProtected(this.app.vault,path))throw Error(tr("禁止发布配置目录内的文件"));
    if(!expected)throw Error(tr("请先同步并核对冲突文件"));
    this.begin();
    try{
      const c=this.state.config,vault=this.app.vault;
      if(file.stat.size>MAX_FILE)throw Error(tr("文件超出同步范围"));
      const p=path;
      validPath(path);
      const revision=this.changed.get(file);
      const bytes=new Uint8Array(await vault.readBinary(file));
      const hash=await digest(bytes);
      const server=await this.login(c,""),history=server.history;
      const view=await history.view(false,await server.inspect());
      if(signature(view,p)!==expected||this.state.tips.some(id=>!view.seen.has(id)))
        throw Error(tr("远程版本已变化，请先同步并重新核对"));
      await server.exclusive(false,async names=>{
        if(await history.view(false,names)!==view)throw Error(tr("远程已更新，请重新同步"));
        this.check();
        if(isProtected(vault,path)||file.path!==path)throw Error(tr("文件超出同步范围"));
        await this.trackUploads(history,()=>history.resolve(view,p,bytes,async()=>{
          if(await history.view(false,await server.inspect())!==view)throw Error(tr("远程已更新，请重新同步"));
          if(await digest(new Uint8Array(await vault.readBinary(file)))!==hash||
             isProtected(vault,path)||this.changed.get(file)!==revision||vault.getAbstractFileByPath(path)!==file||file.path!==path)
            throw Error(tr("本地文件已更新，请再次确认"));
          this.check();
        }));
      });
      const now=history.confirmedView();
      if(now.missing.has(p)||now.hashes.get(p)!==hash||signature(now,p)?.startsWith("case:"))throw Error(tr("发布时产生了新冲突，请重新同步"));
      const base=new Map(this.state.base);
      if(expected.startsWith("case:"))for(const key of base.keys())if(key.toLowerCase()===p.toLowerCase())base.delete(key);
      base.set(p,hash);
      const maintenance={checked:this.state.maintenance?.checked??0,pending:true};
      const state={...this.state,schema:1,maintenance,base:[...base],tips:now.tips};
      this.state=state;
      await this.store(state);
      this.server=server;
      this.clean.delete(path);
      for(const key of this.conflicts.keys())if(key.toLowerCase()===path.toLowerCase())this.conflicts.delete(key);
    }finally{this.end()}
  }
  async sync(full:boolean,report:SyncReport,approval?:string){
    if(full||this.watchIssue||!this.lastScan||Date.now()-this.lastScan>=1800000){
      report.note(this.watchIssue?tr("文件监听或访问异常，重新扫描"):full?tr("全量同步"):tr("首次或定期扫描"));
      this.watchIssue=false;
      this.clean.clear();
      this.lastScan=Date.now();
    }
    const vault=this.app.vault;
    const c=this.state.config;
    const protectedPath=(p:string)=>isProtected(vault,p);
    const base=new Map(this.state.base);
    const check=()=>this.check();
    const server=this.server!;
    const history=server.history;
    const names=await server.inspect();
    const warm=this.owner.warm;
    this.owner.warm=undefined;
    if(warm)cancel(warm.timer);
    if(!full&&warm?.target===this.target()){
      history.reuseVerified(warm.data,warm.tags,server.listed,server.validators);
    }
    const view=await history.view(!this.state.tips.length,names);
    if(this.state.tips.some(id=>!view.seen.has(id)))throw Error(tr("远程历史缺失，请核对服务器目录"));
    check();
    const startRevision=this.revision;
    const {removed,verifyDeletes,applyLocal,hashes,stamps,stats,needsCleanup}=await planLocal({
      vault,protectedPath,view,base,clean:this.clean,changed:this.changed,
      conflicts:this.conflicts,revision:()=>this.revision,check,detail:report.detail,approval
    });
    check();
    const batches=uploadBatches(applyLocal(),removed);
    let confirmed=view;
    try{
      const first=await batches.next();
      if(!first.done||(view.tips.length>1&&!view.missing.size&&!view.conflicts.size&&!stats.conflicts)){
        await this.trackUploads(history,()=>server.exclusive(false,async names=>{
          const unchanged=async(list:string[])=>{
            check();
            if(await history.view(true,list)!==view)throw new RemoteChanged(tr("远程版本已变化，请重新同步"));
          };
          await unchanged(names);
          const head=first.done?await history.stageMerge(view):
            await history.stageBatches(view,batches,first,hashes,server.upload,check);
          await verifyDeletes();
          await unchanged(await server.inspect());
          check();
          await history.publishStaged(view,head);
        }));
        this.published=true;
        confirmed=history.confirmedView();
      }
    }catch(error){
      // Pin the verified history that supplied the applied bytes, never a staged upload.
      if(this.alive()&&this.baseChanged(base)){
        const next={...this.state,schema:1,base:[...base],tips:view.tips};
        this.state=next;
        await this.store(next);
      }
      throw error;
    }
    if(confirmed!==view){
      for(const p of removed){
        if(!confirmed.deleted.has(p)){
          report.detail(tr("保留"),p,tr("另一个设备已修改文件"));
          continue;
        }
        base.delete(p);
        stats.deleted++;
        report.detail(tr("远程删除"),p,tr("本地已删除"));
      }
      for(const [p,hash] of hashes){
        if(confirmed.hashes.get(p)!==hash){stats.conflicts++;report.detail(tr("冲突"),p,tr("发布期间远程版本发生变化"));continue}
        const old=view.layouts.get(p);
        if(old&&!confirmed.layouts.get(p)?.objects.some(id=>old.objects.includes(id)))this.replacedAttachment=true;
        base.set(p,hash);stats.up++;report.detail(tr("上传"),p);
        const stamp=stamps.get(p);
        if(stamp&&this.revision===startRevision)this.clean.set(p,stamp);
      }
    }
    this.check();
    const pending=!!this.state.maintenance?.pending||needsCleanup(confirmed);
    await this.persist(server,base,confirmed.tips,!!(stats.up||stats.down),pending);
    return stats;
  }
  private baseChanged(base:Map<string,string>){
    return base.size!==this.state.base.length||this.state.base.some(([p,h])=>base.get(p)!==h);
  }
  private async persist(server:ReturnType<typeof connect>,base:Map<string,string>,tips:string[],changed:boolean,pending:boolean){
    const c=this.state.config;
    const learned=server.learned(),prior=this.state.profiles?.[this.profileKey];
    if(prior?.upload!==learned.upload||prior?.download!==learned.download||prior?.requests!==learned.requests||
       changed||pending!==(this.state.maintenance?.pending??false)||
       JSON.stringify(this.state.tips)!==JSON.stringify(tips)||
       this.baseChanged(base)){
      const state={schema:1,orphans:this.state.orphans,maintenance:{checked:this.state.maintenance?.checked??0,pending},logLimit:this.logLimit,config:c,base:[...base],tips,
        profiles:{...this.state.profiles,[this.profileKey]:learned}};
      this.state=state;
      await this.store(state);
    }
  }
  concurrency(){
    const saved=this.state.profiles?.[this.profileKey]??initial;
    return {upload:this.server?.upload.limit??saved.upload,download:this.server?.download.limit??saved.download};
  }
}

class Panel extends PluginSettingTab{
  sync:Sync;
  constructor(sync:Sync){super(sync.app,sync);this.sync=sync}
  display(){
    const el=this.containerEl;
    el.empty();
    const c={...this.sync.state.config};
    const row=(title:string,desc?:string)=>{
      const item=new Setting(el).setName(title);
      if(mobile){
        item.settingEl.style.flexWrap="wrap";
        item.controlEl.style.flexWrap="wrap";
        item.controlEl.style.maxWidth="100%";
      }
      item.settingEl.style.alignItems="center";
      item.controlEl.style.alignItems="center";
      item.infoEl.style.alignSelf="center";
      if(desc)item.setDesc(desc);
      else item.descEl.hidden=true;
      return item;
    };
    let password="",revision=0,masked=false;
    const refresh=async()=>{
      const id=++revision;
      const stored=await this.sync.hasPassword({...c});
      if(id!==revision||password)return;
      if(input.ownerDocument.activeElement===input){input.placeholder=stored?"********":"";return}
      masked=stored;
      input.value=stored?"********":"";
    };
    row(tr("服务器目录"),mobile?tr("请使用不重定向的可信 HTTPS 地址"):tr("WebDAV 地址，推荐 HTTPS"))
      .addText(t=>t.setPlaceholder("https://nas.example/dav/").setValue(c.url).onChange(v=>{c.url=v.trim();void refresh()}));
    row(tr("远程文件夹"),tr("各端使用同一专用目录"))
      .addText(t=>t.setValue(c.remote).onChange(v=>{c.remote=v.trim().normalize("NFC")}));
    row(tr("用户名")).addText(t=>t.setValue(c.user).onChange(v=>{c.user=v.trim();void refresh()}));
    let input!:HTMLInputElement;
    row(tr("密码")).addText(t=>{
      input=t.inputEl;
      input.type="password";
      input.autocomplete="new-password";
      input.onfocus=()=>{if(masked){masked=false;input.value="";input.placeholder="********"}};
      input.onblur=()=>{input.placeholder="";if(!password)void refresh()};
      t.onChange(v=>{masked=false;password=v;revision++});
    });
    void refresh();
    row(tr("自动同步"),mobile?tr("启动、返回前台及前台定时同步"):tr("启动、退出及定时同步"))
      .addToggle(t=>t.setValue(c.auto).onChange(v=>{c.auto=v}));
    row(tr("自动同步间隔"),tr("1–1440 分钟，默认 5 分钟"))
      .addText(t=>{
        const input=t.inputEl;
        input.type="number";
        input.min="1";
        input.max="1440";
        input.style.width="7em";
        t.setValue(String(c.intervalMinutes??defaultInterval)).onChange(v=>{c.intervalMinutes=Number(v)});
      });
    const current=this.sync.concurrency();
    c.limits={...maximum,...c.limits};
    for(const key of ["upload","download"] as const){
      row((key==="upload"?tr("上传"):tr("下载"))+tr("并发上限"),tr("当前 ")+current[key]+tr("，自动调整"))
        .addSlider(s=>s.setLimits(1,maximum[key],1).setValue(c.limits![key]).setDynamicTooltip()
          .onChange(n=>{c.limits![key]=n}));
    }
    row(tr("日志详情"))
      .addButton(b=>b.setButtonText(tr("最近一次")).onClick(()=>this.sync.details()))
      .addButton(b=>b.setButtonText(tr("查看日志")).onClick(()=>this.sync.details(true)));
    let limit=String(this.sync.logLimit);
    row(tr("日志记录上限"),tr("1–5000 条，超出后删除旧记录"))
      .addText(t=>{t.inputEl.type="number";t.inputEl.style.width="7em";t.setValue(limit).onChange(v=>{limit=v})});
    row("").addButton(b=>b.setButtonText(tr("保存")).setCta().onClick(async()=>{
      try{await this.sync.save({...c},password,Number(limit));this.display();new Notice(tr("配置已保存"))}
      catch(e){new Notice(message(e),10000)}
    })).addButton(b=>b.setButtonText(tr("测试连接")).onClick(async()=>{
      try{await this.sync.testConnection({...c},password);new Notice(tr("连接成功，服务器目录可读"))}
      catch(e){new Notice(message(e),10000)}
    })).addButton(b=>b.setButtonText(tr("立即同步")).setTooltip(tr("使用已保存的配置同步")).onClick(async()=>{await this.sync.run()}));
  }
}
