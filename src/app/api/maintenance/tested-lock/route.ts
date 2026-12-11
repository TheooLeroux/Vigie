import { readTestedLock } from "../../../../lib/updates/browser-test-storage";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const access = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("authorization") || "")?.[1];
  const bytes = access && await readTestedLock(access);
  const headers = { "Cache-Control":"private, no-store", "Content-Type":"application/octet-stream" };
  if (!bytes) return new Response(null,{status:404,headers});
  return new Response(new Uint8Array(bytes),{headers});
}
