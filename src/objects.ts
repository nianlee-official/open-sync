import {tr} from "./i18n.ts";
export const hashPattern=/^[a-f0-9]{64}$/;
export const payload=/^[bcp]-[a-f0-9]{64}\.bin$/;
export const tipPattern=/^r-([a-f0-9]{64})\.tip$/;
export const indexPattern=/^s-\d{8}-([a-f0-9]{64})\.idx$/;
export const busyPattern=/^(gc|write)-[a-f0-9]{32}\.busy$/;
export const markerId=(name:string)=>tipPattern.exec(name)?.[1]??indexPattern.exec(name)?.[1];
export const removable=(name:string)=>payload.test(name)||(name.startsWith("tips-v1/")&&!!markerId(name.slice(8)));
function objectName(kind:string,id:string){
  if(typeof id!=="string"||!hashPattern.test(id))throw Error(tr("无效的对象摘要"));
  return kind+"-"+id+".bin";
}
export const recordName=(id:string)=>objectName("c",id);
export const pageName=(id:string)=>objectName("p",id);
export const blockName=(id:string)=>objectName("b",id);
