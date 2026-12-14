import { ApiError } from "../http";

// Re-run the entire read, including the production identity and signature checks.
// Never accept a stale proof or retry a mutation.
export async function verifyDuringDeployment(read: () => Promise<void>,
  pause = () => new Promise(resolve => setTimeout(resolve, 5_000))) {
  try {
    await read();
  } catch (error) {
    if (!(error instanceof ApiError) || ![409, 502, 503, 504].includes(error.status)) throw error;
    await pause();
    await read();
  }
}
