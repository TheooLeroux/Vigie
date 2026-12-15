import { takeCatalogLock } from "@/lib/updates/catalog-transfer";

export const runtime="nodejs";
export async function POST(request:Request){
  const token=/^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("authorization")||"")?.[1];
  const body=token && await takeCatalogLock(token).catch(()=>undefined);
  return new Response(body || null,{status:body?200:404,headers:{
    "cache-control":"private, no-store","content-type":"application/octet-stream","x-content-type-options":"nosniff"
  }});
}
