// Some desktop hosts expose timers only through Node.
function timers():Pick<typeof globalThis,"setTimeout"|"clearTimeout">{
  return typeof setTimeout==="function"?globalThis:require("node:timers");
}
export const expire=(fn:()=>void,ms:number)=>timers().setTimeout(fn,ms);
export const cancel=(timer:ReturnType<typeof expire>)=>timers().clearTimeout(timer);
export const delay=(ms:number)=>new Promise<void>(resolve=>expire(resolve,ms));
