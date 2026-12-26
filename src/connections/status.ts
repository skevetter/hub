import type { QueryClient } from "@tanstack/react-query";
import type { ConnectionProvider, ConnectionStatus } from "./functions.js";

export type ProviderConnectionStatus = ConnectionStatus[ConnectionProvider];

export function connectionsQueryKey(accountId: string, organizationId: string) {
  return ["connections", accountId, organizationId] as const;
}

export async function refreshConnections(
  queryClient: QueryClient,
  accountId: string,
  organizationId: string,
): Promise<void> {
  await queryClient.invalidateQueries({
    queryKey: connectionsQueryKey(accountId, organizationId),
    refetchType: "all",
  });
}
