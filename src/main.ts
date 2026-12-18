import {Modal,Plugin,PluginSettingTab,Notice,Setting,TFile} from "obsidian";
import {SyncReport,readLog,saveLog,retention,showLog} from "./log.ts";
import {digest,utf8} from "./dav.ts";
import {maximum,initial,type Limits} from "./adaptive.ts";
import {BulkDelete,planLocal,signature,uploadBatches} from "./local.ts";
import {setTimeout as expire} from "node:timers";
import {validPath,type History} from "./history.ts";
import {MAX_FILE} from "./blocks.ts";
import {connect,validate,type Config} from "./server.ts";
import {reclaim,type Preview} from "./reclaim.ts";

const defaults:Config={url:"",user:"",remote:"",auto:false};
class RemoteChanged extends Error{}
const lifecycle=Symbol.for("remote-sync.lifecycle");
type Warm={timer:NodeJS.Timeout,target:string,data:ReturnType<History["seed"]>,tags:Map<string,string>};
type Owner={warm?:Warm,active?:Sync,pending?:Promise<void>};
const isProtected=(vault:Plugin["app"]["vault"],path:string)=>
  (path.toLowerCase()+"/").startsWith(vault.configDir.toLowerCase()+"/");
type State={maintenance?:{checked:number,pending:boolean},logLimit?:number,config:Config,base:[string,string][],tips:string[],profiles?:Record<string,Limits>};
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
      showLog(this.app,!history&&this.latest.length?"最近一次同步详情":"同步日志",lines);
    }catch{new Notice("无法读取本地同步日志")}
  }
  private async writeLog(lines:string[],replace?:string){
    const pending=saveLog(this.app.vault,lines,this.logLimit,()=>this.check(),replace);
    this.owner.pending=pending.catch(()=>{});
    await pending;
  }
  async setLimit(limit:number){
    if(limit!==retention(limit))throw Error("请输入 1 到 5000 的整数");
    this.begin();
    try{
      const next={...this.state,schema:1,logLimit:limit};
      await this.store(next);
      this.state=next;
      await this.writeLog([]);
    }finally{this.busy=false}
  }
  busy=false;
  private cleaning?:Promise<void>;
  stopped=false;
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
  encrypted(){
    const storage=this.app.secretStorage as {isEncryptionAvailable?:()=>boolean}|undefined;
    try{return storage?.isEncryptionAvailable?.()===true}catch{return false}
  }
  private owner:Owner={};
  async onload(){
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
    }catch{throw Error("读取或解析 Remote Sync 同步状态失败，已停止加载以保护同步基准")}
    if(!this.alive())return;
    this.state.config={...defaults,remote:this.app.vault.getName().normalize("NFC")};
    if(saved?.schema===1&&saved.config?.url===""&&saved.logLimit){
      this.state.logLimit=retention(saved.logLimit);
    }else if(saved!=null&&saved.schema===1&&saved.config?.remote&&
      Array.isArray(saved.base)&&Array.isArray(saved.tips)&&
      (saved.maintenance===undefined||(typeof saved.maintenance?.pending==="boolean"&&
        Number.isSafeInteger(saved.maintenance.checked)&&saved.maintenance.checked>=-1))){
      this.state=saved;
      this.profileKey=await secret(this.state.config);
    }else if(saved!=null)new Notice("不支持此配置版本，已停用同步。请核对同步范围后重新配置。",12000);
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
    this.addCommand({id:"details",name:"查看同步详情",callback:()=>this.details()});
    this.addCommand({id:"sync-log",name:"查看同步日志",callback:()=>this.details(true)});
    this.addCommand({id:"sync",name:"立即双向同步",callback:()=>this.run()});
    this.addCommand({id:"full-sync",name:"完整核对并双向同步",callback:()=>this.run(false,true)});
    this.addCommand({id:"resolve-current",name:"解决冲突：用本地文件覆盖远端",callback:()=>{
      const file=this.app.workspace.getActiveFile();
      if(!file||!this.conflicts.has(file.path)){new Notice("请先同步，再打开有冲突的原文件。");return}
      const dialog=new Modal(this.app);
      const signature=this.conflicts.get(file.path)!;
      const path=file.path;
      dialog.titleEl.setText("用本地文件覆盖远端？");
      if(/^(case:)?missing:/.test(signature))dialog.contentEl.createEl("p",{text:"迟到版本缺少数据块。确认后将用本地完整文件替代缺失版本，请先核对原设备或备份。"});
      if(signature.startsWith("case:"))dialog.contentEl.createEl("p",{text:"远程将只保留当前文件名的大小写。请先合并所有版本，其他设备的本地文件不会自动改名。"});
      dialog.contentEl.createEl("p",{text:"将用本机已保存的「"+path+"」覆盖远端版本。远端独有的内容会丢失，插件不会保留副本。"});
      new Setting(dialog.contentEl).addButton(b=>b.setButtonText("确认覆盖远端").setCta().onClick(async()=>{
        dialog.close();
        try{
          if(file.path!==path||this.conflicts.get(path)!==signature)throw Error("冲突状态已变化，请重新同步");
          await this.resolveFile(file);new Notice("已用本地文件覆盖远端");
        }catch(e){new Notice(message(e),10000)}
      }));
      dialog.open();
    }});
    this.addRibbonIcon("refresh-cw","Remote Sync 双向同步",()=>this.run());
    this.app.workspace.onLayoutReady(()=>{
      if(!this.stopped)this.registerInterval(window.setInterval(()=>{
        if(this.state.config.auto&&!this.busy)void this.run(true);
      },300000));
    });
  }
  onunload(){
    this.session=undefined;
    this.stopped=true;
    const owner=this.owner;
    if(owner.active!==this)return;
    owner.active=undefined;
    const data=!this.busy&&!this.unverified&&this.server?.history.handoff();
    if(data&&this.server){
      const tags=this.server.validators;
      const timer=expire(()=>{if(owner.warm?.timer===timer)owner.warm=undefined},30000).unref();
      owner.warm={target:this.target(),data,tags,timer};
    }
  }
  private target(){return JSON.stringify([this.profileKey,this.state.config.remote])}
  private alive(){return !this.stopped&&this.owner.active===this}
  check(){if(!this.alive())throw Error("插件已关闭")}
  private begin(){
    this.check();
    if(this.busy)throw Error("请等待当前操作完成");
    this.busy=true;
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
      if(await adapter.read(path)!==content)throw Error("读回内容不一致");
      this.unverified=false;
    })().catch(error=>{throw Error("同步状态保存或校验失败："+message(error))});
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
    const full=prior?.checked===-1||(this.published&&view.seen.size-checked>=100);
    if(!full&&!prior?.pending)return;
    if(!full&&!flush&&!this.replacedAttachment&&!this.server!.history.cleanupDue())return;
    if(view.tips.length!==1||view.missing.size||view.conflicts.size||this.conflicts.size)return;
    this.busy=true;
    this.cleaning=this.cleanup(full?view.seen.size:checked,!full).finally(()=>{
      this.cleaning=undefined;
      this.busy=false;
    });
  }
  private async cleanup(checked:number,incremental:boolean){
    let status="自动回收推迟，将在下次回收时重试";
    try{
      const server=await this.login(this.state.config,"");
      this.check();
      if(!incremental){
        const intent={...this.state,schema:1,maintenance:{checked:-1,pending:true}};
        await this.store(intent);
        this.state=intent;
      }
      const result=await server.exclusive(true,()=>reclaim(server,this.state.tips,()=>this.check(),"automatic",undefined,true,incremental,this.server));
      const tips=result.count?server.history.confirmedView().tips:this.state.tips;
      const next={...this.state,schema:1,tips,maintenance:{checked,pending:false}};
      await this.store(next);
      this.state=next;
      if(result.count)this.server=server;
      status=result.count?"自动回收完成，清理 "+result.count+" 个旧对象，约 "+(result.bytes/1024).toFixed(1)+" KiB"
        :"自动回收检查完成，无可清理对象";
    }catch(error){
      const reason=message(error);
      if(reason.includes("其他设备"))status+="（其他设备正在写入或回收）";
      else if(reason.includes("变化"))status+="（远程版本变化）";
      else status+="（"+(reason.match(/HTTP\s+\d{3}\b/i)?.[0]??"未通过检查或操作中断")+"）";
      // A partial deletion may have invalidated cached objects.
      this.server=undefined;
    }
    if(!this.alive())return;
    const summary=this.latest[0]!;
    this.latest[0]=summary+" · "+(incremental?"增量回收检查":"全库历史检查")+" · "+status;
    try{await this.writeLog([this.latest[0]],summary)}
    catch{if(this.alive())new Notice("自动回收日志写入失败")}
  }
  async collect(preview?:Preview){
    this.begin();
    try{
      const config=this.state.config;
      if(!config.url)throw Error("请先保存 WebDAV 配置");
      const target=JSON.stringify([await secret(config),config.remote]);
      if(preview&&preview.target!==target)throw Error("服务器或账号或远程文件夹已变化，请重新扫描");
      const server=await this.login(config,"");
      const scan=()=>reclaim(server,this.state.tips,()=>this.check(),target,preview);
      this.check();
      if(!preview){await server.inspect();this.check();return await scan()}
      this.server=undefined;
      return await server.exclusive(true,scan);
    }finally{this.busy=false}
  }
  private savedPassword(key:string){
    return (this.session?.key===key?this.session.password:"")||
      (this.encrypted()?this.app.secretStorage.getSecret(key):null)||"";
  }
  async hasPassword(c:Config){
    try{return !!c.user&&!!this.savedPassword(await secret(c))}
    catch{return false}
  }
  async login(c:Config,password:string){
    const key=await secret(c);
    const pwd=c.user?(password||this.savedPassword(key)):"";
    if(c.user&&!pwd)throw Error("请输入密码或应用专用密码");
    return connect(c,pwd,this.state.profiles?.[key]);
  }
  async save(c:Config,password:string){
    this.begin();
    try{
      const server=await this.login(c,password);
      await server.open();
      this.check();
      const old=this.state.config;
      const key=await secret(c);
      this.check();
      const sessionOnly=!!c.user&&!this.encrypted();
      const session=sessionOnly?{key,password:password||(this.session?.key===key?this.session.password:"")}:undefined;
      if(password&&c.user&&!sessionOnly)this.app.secretStorage.setSecret(key,password);
      const same=old.url===c.url&&old.user===c.user&&old.remote===c.remote;
      const next={schema:1,maintenance:same?this.state.maintenance:undefined,logLimit:this.logLimit,config:{...c},base:same?this.state.base:[],tips:same?this.state.tips:[],
        profiles:{...this.state.profiles,[key]:server.learned()}};
      await this.store(next);
      this.profileKey=key;
      this.session=session;
      if(session)new Notice("无法确认系统加密能力，密码仅在本次插件会话有效。重新加载后请重新输入。",12000);
      this.state=next;
      this.conflicts.clear();
      this.clean.clear();
      this.server=server;
    }finally{this.busy=false}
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
    let summary="同步中止";
    try{
      const c=this.state.config;
      if(!c.url)throw Error("请先在 Remote Sync 设置中配置服务器");
      if(this.unverified)await this.store({...this.state,schema:1});
      if(!this.server||full||this.server.history.hasMissing())this.server=await this.login(c,"");
      this.check();
      active=this.server;
      const pass=async(reset:boolean,token?:string)=>this.sync(reset,report,token).catch(async error=>{
        if(!(error instanceof RemoteChanged))throw error;
        this.check();
        report.detail("重试","同步期间有其他设备提交，已重新核对");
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
      summary="上传 "+result.up+"，下载 "+result.down+"，冲突 "+result.conflicts+"，跳过 "+result.skipped+
        (result.deleted?"，删除 "+result.deleted:"");
      this.check();
      if(!quiet||result.deleted||result.up||result.down||result.conflicts||result.skipped)
        new Notice("Remote Sync "+summary+(report.issues.length?"\n"+(report.issues.find(line=>line.startsWith("跳过"))??report.issues[0])+"\n可在命令面板查看同步详情":""),10000);
      completed=!result.conflicts;
      flush ||= !result.up&&!result.down&&(!result.deleted||this.published);
      return result;
    }catch(e){
      if(!this.alive())return;
      if(e instanceof BulkDelete&&!quiet){
        const config=this.state.config;
        const dialog=new Modal(this.app);
        dialog.titleEl.setText("确认删除远端 "+e.paths.length+" 个文件？");
        dialog.contentEl.createEl("p",{text:"其他设备同步后也会删除未修改的对应文件。请确认本地目录可正常访问。插件不会保留副本。"});
        const list=dialog.contentEl.createEl("pre",{text:e.paths.join("\n")});
        list.style.maxHeight="35vh";
        list.style.overflow="auto";
        new Setting(dialog.contentEl).addButton(b=>b.setButtonText("确认删除并同步").setWarning().onClick(()=>{
          dialog.close();
          if(this.state.config!==config||this.busy){new Notice("请重新同步并核对删除范围");return}
          void this.run(false,true,e.token);
        }));
        dialog.open();
      }
      const code=message(e).match(/HTTP\s+\d{3}\b/i)?.[0];
      summary+=" · "+(this.unverified?"同步状态未通过写入校验":code??"请检查同步错误通知及连接设置");
      const server=this.server;
      this.server=undefined;
      if(server&&this.profileKey&&!this.unverified){
        const profiles={...this.state.profiles,[this.profileKey]:server.learned()};
        this.state.profiles=profiles;
        try{await this.store({...this.state,schema:1})}
        catch{new Notice("同步状态写入失败，下次同步前将重新校验")}
      }
      new Notice("Remote Sync 同步中止："+message(e),12000);
    }
    finally{
      try{
        if(this.alive()){
          if(active)for(const lane of [active.upload,active.download]){
            const reason=lane.takeDiagnostic();
            if(reason)report.note(reason);
          }
          this.latest=report.finish(full?"完整核对":quiet?"自动同步":"手动同步",summary);
          await this.writeLog(this.latest);
        }
      }catch{if(this.alive())new Notice("同步日志写入失败，仍可查看本次同步详情")}
      finally{
        this.busy=false;
        if(completed&&this.alive())this.scheduleCleanup(flush);
      }
    }
  }
  async resolveFile(file:TFile){
    const path=file.path,expected=this.conflicts.get(path);
    if(isProtected(this.app.vault,path))throw Error("禁止发布配置目录内的文件");
    if(!expected)throw Error("请先同步并核对冲突文件");
    this.begin();
    try{
      const c=this.state.config,vault=this.app.vault;
      if(file.stat.size>MAX_FILE)throw Error("文件超出同步范围");
      const p=path;
      validPath(path);
      const revision=this.changed.get(file);
      const bytes=new Uint8Array(await vault.readBinary(file));
      const hash=await digest(bytes);
      const server=await this.login(c,""),history=server.history;
      const view=await history.view(false,await server.inspect());
      if(signature(view,p)!==expected||this.state.tips.some(id=>!view.seen.has(id)))
        throw Error("远程版本已变化，请先同步并重新核对");
      await server.exclusive(false,async names=>{
        if(await history.view(false,names)!==view)throw Error("远程已更新，请重新同步");
        this.check();
        if(isProtected(vault,path)||file.path!==path)throw Error("文件超出同步范围");
        await history.resolve(view,p,bytes,async()=>{
          if(await history.view(false,await server.inspect())!==view)throw Error("远程已更新，请重新同步");
          if(await digest(new Uint8Array(await vault.readBinary(file)))!==hash||
             isProtected(vault,path)||this.changed.get(file)!==revision||vault.getAbstractFileByPath(path)!==file||file.path!==path)
            throw Error("本地文件已更新，请再次确认");
          this.check();
        });
      });
      const now=history.confirmedView();
      if(now.missing.has(p)||now.hashes.get(p)!==hash||signature(now,p)?.startsWith("case:"))throw Error("发布时产生了新冲突，请重新同步");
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
    }finally{this.busy=false}
  }
  async sync(full:boolean,report:SyncReport,approval?:string){
    if(full||this.watchIssue||!this.lastScan||Date.now()-this.lastScan>=1800000){
      report.note(this.watchIssue?"文件监听或访问异常，重新扫描":full?"完整核对":"首次或定期扫描");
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
    if(!full&&warm?.target===this.target()){
      history.reuseVerified(warm.data,warm.tags,server.listed,server.validators);
    }
    const view=await history.view(!this.state.tips.length,names);
    if(this.state.tips.some(id=>!view.seen.has(id)))throw Error("远程历史缺失，请核对服务器目录");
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
        await server.exclusive(false,async names=>{
          const unchanged=async(list:string[])=>{
            check();
            if(await history.view(true,list)!==view)throw new RemoteChanged("远程版本已变化，请重新同步");
          };
          await unchanged(names);
          const head=first.done?await history.stageMerge(view):
            await history.stageBatches(view,batches,first,hashes,server.upload,check);
          await verifyDeletes();
          await unchanged(await server.inspect());
          check();
          await history.publishStaged(view,head);
        });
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
          report.detail("保留",p,"另一个设备已修改文件");
          continue;
        }
        base.delete(p);
        stats.deleted++;
        report.detail("远程删除",p,"本地已删除");
      }
      for(const [p,hash] of hashes){
        if(confirmed.hashes.get(p)!==hash){stats.conflicts++;report.detail('冲突',p,'发布期间远程版本发生变化');continue}
        const old=view.layouts.get(p);
        if(old&&!confirmed.layouts.get(p)?.objects.some(id=>old.objects.includes(id)))this.replacedAttachment=true;
        base.set(p,hash);stats.up++;report.detail('上传',p);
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
    if(prior?.upload!==learned.upload||prior?.download!==learned.download||
       changed||pending!==(this.state.maintenance?.pending??false)||
       JSON.stringify(this.state.tips)!==JSON.stringify(tips)||
       this.baseChanged(base)){
      const state={schema:1,maintenance:{checked:this.state.maintenance?.checked??0,pending},logLimit:this.logLimit,config:c,base:[...base],tips,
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
    row("服务器目录","WebDAV 地址，推荐 HTTPS。")
      .addText(t=>t.setPlaceholder("https://nas.example/dav/").setValue(c.url).onChange(v=>{c.url=v.trim();void refresh()}));
    row("远程文件夹","各端使用同一专用目录。")
      .addText(t=>t.setValue(c.remote).onChange(v=>{c.remote=v.trim().normalize("NFC")}));
    row("用户名").addText(t=>t.setValue(c.user).onChange(v=>{c.user=v.trim();void refresh()}));
    let input!:HTMLInputElement;
    row("密码").addText(t=>{
      input=t.inputEl;
      input.type="password";
      input.autocomplete="new-password";
      input.onfocus=()=>{if(masked){masked=false;input.value="";input.placeholder="********"}};
      input.onblur=()=>{input.placeholder="";if(!password)void refresh()};
      t.onChange(v=>{masked=false;password=v;revision++});
    });
    void refresh();
    row("自动同步","每 5 分钟同步，删除也会同步。")
      .addToggle(t=>t.setValue(c.auto).onChange(v=>{c.auto=v}));
    const current=this.sync.concurrency();
    c.limits={...maximum,...c.limits};
    for(const key of ["upload","download"] as const){
      row((key==="upload"?"上传":"下载")+"并发上限","当前 "+current[key]+"，自动调整。")
        .addSlider(s=>s.setLimits(1,maximum[key],1).setValue(c.limits![key]).setDynamicTooltip()
          .onChange(n=>{c.limits![key]=n}));
    }
    row("完整核对","重新读取两端文件后同步。")
      .addButton(b=>b.setButtonText("完整核对并同步").onClick(async()=>{await this.sync.run(false,true)}));
    row("同步详情","日志仅保存在本机。")
      .addButton(b=>b.setButtonText("最近一次").onClick(()=>this.sync.details()))
      .addButton(b=>b.setButtonText("查看日志").onClick(()=>this.sync.details(true)));
    let limit=String(this.sync.logLimit);
    row("日志记录上限","1–5000 条，超出后删除旧记录。")
      .addText(t=>{t.inputEl.type="number";t.inputEl.style.width="7em";t.setValue(limit).onChange(v=>{limit=v})})
      .addButton(b=>b.setButtonText("保存上限").onClick(async()=>{
        try{await this.sync.setLimit(Number(limit));new Notice("日志上限已保存")}
        catch(e){new Notice(message(e))}
      }));
    row("").addButton(b=>b.setButtonText("测试连接并保存").setCta().onClick(async()=>{
      try{await this.sync.save({...c},password);this.display();new Notice("已连接并保存")}
      catch(e){new Notice(message(e),10000)}
    })).addButton(b=>b.setButtonText("按已保存配置同步").onClick(async()=>{await this.sync.run()}));
  }
}
