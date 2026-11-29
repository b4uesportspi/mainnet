import { useCallback } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { usePiNetwork } from "@/hooks/use-pi-network";
import { YOUTUBE_PROMOTIONS_ENABLED } from "@shared/feature-flags";

export interface YoutubeOAuthConnection {
  configured: boolean;
  connected: boolean;
  email?: string;
}

const YOUTUBE_CONNECTION_QUERY_KEY = ["/api/advertisements/youtube/oauth/status"];

export function useYoutubeOAuth() {
  const { token, user } = usePiNetwork();
  const queryClient = useQueryClient();
  const query = useQuery<YoutubeOAuthConnection>({
    queryKey: [...YOUTUBE_CONNECTION_QUERY_KEY, user?.id],
    enabled: Boolean(token),
    queryFn: async () => {
      const response = await apiRequest("GET", "/api/advertisements/youtube/oauth/status");
      return response.json();
    },
    staleTime: 30_000,
    refetchOnWindowFocus: true,
  });

  const connect = useCallback(async () => {
    if (!YOUTUBE_PROMOTIONS_ENABLED) {
      throw new Error("YouTube promotions are temporarily paused");
    }
    const response = await apiRequest("POST", "/api/advertisements/youtube/oauth/start");
    const result = await response.json() as { authorizationUrl: string };
    if (!result.authorizationUrl) throw new Error("Google did not provide a sign-in URL");
    if (/PiBrowser/i.test(window.navigator.userAgent) && typeof window.Pi?.openUrlInSystemBrowser === "function") {
      await window.Pi.openUrlInSystemBrowser(result.authorizationUrl);
      return;
    }
    window.location.assign(result.authorizationUrl);
  }, []);

  const disconnect = useCallback(async () => {
    await apiRequest("DELETE", "/api/advertisements/youtube/oauth/disconnect");
    await queryClient.invalidateQueries({ queryKey: YOUTUBE_CONNECTION_QUERY_KEY });
  }, [queryClient]);

  return {
    ...query,
    connection: query.data,
    hasB4USession: Boolean(token),
    connect,
    disconnect,
  };
}
