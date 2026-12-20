export type AdNetworkStatus = "checking" | "supported" | "unsupported" | "unavailable";

export function getAdNetworkStatus(
  sdkInitialized: boolean,
  nativeFeatures: readonly string[] | null,
): Exclude<AdNetworkStatus, "checking"> {
  if (!sdkInitialized || nativeFeatures === null) return "unavailable";
  return nativeFeatures.includes("ad_network") ? "supported" : "unsupported";
}
