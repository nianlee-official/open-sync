export type Bytes = Uint8Array<ArrayBuffer>;
export const utf8 = (value: string) => new TextEncoder().encode(value);
export const textOf = (bytes: Bytes) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
export const json = (value: unknown) => utf8(JSON.stringify(value));
export const hex = (bytes: Bytes) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
export const uid = () => hex(crypto.getRandomValues(new Uint8Array(16)));
export const digest = async (bytes: Bytes) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));

export type Reply = { status: number; etag?: string; bytes: Bytes };
export type Request = (method: string, name: string, body?: Bytes, headers?: Record<string, string>) => Promise<Reply>;

export function success(r: Reply, at: string): Reply {
  if (![200, 201, 204].includes(r.status)) throw new Error(at + " HTTP " + r.status);
  return r;
}

export const createOnly = { "If-None-Match": "*" };
export const fresh = { "Cache-Control": "no-cache" };

export async function verifiedPut(send: Request, name: string, bytes: Bytes) {
  const put = await send("PUT", name, bytes, createOnly);
  if (put.status !== 412) success(put, "create object");
  const read = success(await send("GET", name, undefined, fresh), "verify object");
  if (await digest(read.bytes) !== await digest(bytes)) throw new Error("Stored object differs");
  return put.status === 201;
}
