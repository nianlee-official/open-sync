import {hashPattern} from "./objects.ts";

export const record=(v:unknown):v is Record<string,unknown> =>
  typeof v==="object"&&v!==null&&!Array.isArray(v);
export const array=(v:unknown):v is unknown[]=>Array.isArray(v);
export const strings=(v:unknown):v is string[]=>array(v)&&v.every(s=>typeof s==="string");
export const hash=(v:unknown):v is string=>typeof v==="string"&&hashPattern.test(v);
export const hashes=(v:unknown):v is string[]=>array(v)&&v.every(hash);
export const integer=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v);
