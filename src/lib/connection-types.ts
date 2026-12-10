export const connectionProviders = ["o2switch", "Vercel", "Railway"] as const;
export type ConnectionProvider = (typeof connectionProviders)[number];
export type ConnectionAccess = { checkedAt: string; error: string | null };
export type HostedProjectSearch = { provider: ConnectionProvider | ""; query: string };
