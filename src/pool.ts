// A failed operation must drain in-flight requests before releasing the writer marker.
export async function parallel<T>(items:readonly T[],limit:number,work:(item:T)=>Promise<unknown>){
  let cursor=0,failed=false;
  const worker=async()=>{
    while(!failed&&cursor<items.length){
      const item=items[cursor++]!;
      try{await work(item)}catch(error){failed=true;throw error}
    }
  };
  const result=await Promise.allSettled(Array.from({length:Math.min(limit,items.length)},worker));
  for(const entry of result)if(entry.status==="rejected")throw entry.reason;
}
