export const expire=(fn:()=>void,ms:number)=>window.setTimeout(fn,ms);
export const cancel=(timer:number)=>window.clearTimeout(timer);
export const delay=(ms:number)=>new Promise<void>(resolve=>expire(resolve,ms));
