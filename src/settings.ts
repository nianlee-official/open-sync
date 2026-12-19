import {Notice,Platform,PluginSettingTab,Setting} from "obsidian";
import {tr} from "./i18n.ts";
import {maximum} from "./adaptive.ts";
import type {Config} from "./server.ts";
import type Sync from "./main.ts";

const mobile=Platform?.isMobile===true;
export const defaultInterval=5;
const integer=(value:string)=>/^[0-9]+$/.test(value)?Number(value):NaN;

export class Panel extends PluginSettingTab{
  sync:Sync;
  constructor(sync:Sync){super(sync.app,sync);this.sync=sync}
  display(){this.renderSettings({...this.sync.state.config})}
  private renderSettings(c:Config,limit=String(this.sync.logLimit)){
    const el=this.containerEl;
    el.empty();
    const s3=c.backend==="s3";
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
    row(tr("存储类型")).addDropdown(d=>d.addOption("webdav","WebDAV").addOption("s3","S3")
      .setValue(c.backend??"webdav").onChange(v=>{
        const backend=v==="s3"?"s3":"webdav";
        const saved=this.sync.state.config;
        const restore=(saved.backend??"webdav")===backend;
        this.renderSettings({...c,backend,url:restore?saved.url:"",user:restore?saved.user:"",
          addressingStyle:backend==="s3"?(restore?saved.addressingStyle:"path"):undefined,
          bucket:backend==="s3"&&restore?saved.bucket:undefined,
          region:backend==="s3"?saved.region??"us-east-1":undefined},limit);
      }));
    if(s3){
      row(tr("寻址方式")).addDropdown(d=>d.addOption("path","Path Style")
        .addOption("virtual-hosted","Virtual Hosted Style")
        .setValue(c.addressingStyle??"path").onChange(v=>{
          c.addressingStyle=v==="virtual-hosted"?"virtual-hosted":"path";
          void refresh();
        }));
      row(tr("服务端点"),tr("填写不含桶名的 HTTPS 地址"))
        .addText(t=>t.setPlaceholder("https://s3.us-east-1.amazonaws.com/")
          .setValue(c.url).onChange(v=>{c.url=v.trim();void refresh()}));
      row(tr("存储桶名称")).addText(t=>t.setPlaceholder("my-bucket").setValue(c.bucket??"")
        .onChange(v=>{c.bucket=v.trim();void refresh()}));
      row(tr("区域")).addText(t=>t.setValue(c.region??"").onChange(v=>{c.region=v.trim();void refresh()}));
    }else{
      row(tr("服务器目录"),mobile?tr("请使用不重定向的可信 HTTPS 地址"):tr("WebDAV 地址，推荐 HTTPS"))
        .addText(t=>t.setPlaceholder("https://nas.example/dav/").setValue(c.url).onChange(v=>{c.url=v.trim();void refresh()}));
    }
    row(tr("远程文件夹"),tr("各端使用同一专用目录"))
      .addText(t=>t.setValue(c.remote).onChange(v=>{c.remote=v.trim().normalize("NFC")}));
    row(s3?"Access Key ID":tr("用户名")).addText(t=>t.setValue(c.user).onChange(v=>{c.user=v.trim();void refresh()}));
    let input!:HTMLInputElement;
    row(s3?"Secret Access Key":tr("密码")).addText(t=>{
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
        t.inputEl.inputMode="numeric";
        t.setValue(String(c.intervalMinutes??defaultInterval)).onChange(v=>{c.intervalMinutes=integer(v)});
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
    row(tr("日志记录上限"),tr("1–5000 条，超出后删除旧记录"))
      .addText(t=>{t.inputEl.inputMode="numeric";t.setValue(limit).onChange(v=>{limit=v})});
    row("").addButton(b=>b.setButtonText(tr("保存")).setCta().onClick(async()=>{
      try{await this.sync.save({...c},password,integer(limit));this.display();new Notice(tr("配置已保存"))}
      catch(e){new Notice(e instanceof Error?e.message:String(e),10000)}
    })).addButton(b=>b.setButtonText(tr("测试连接")).onClick(async()=>{
      try{await this.sync.testConnection({...c},password);new Notice(tr("连接成功，服务器目录可读"))}
      catch(e){new Notice(e instanceof Error?e.message:String(e),10000)}
    })).addButton(b=>b.setButtonText(tr("立即同步")).setTooltip(tr("使用已保存的配置同步")).onClick(async()=>{await this.sync.run()}));
  }
}
