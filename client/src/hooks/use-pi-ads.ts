import { useState, useEffect } from 'react';
import { piSDK } from '@/lib/pi-sdk';
import { getAdNetworkStatus, type AdNetworkStatus } from '@/lib/pi-ads-status';

type AdType = "interstitial" | "rewarded";

type ShowAdResponse =
  | {
      type: "interstitial";
      result: "AD_CLOSED" | "AD_DISPLAY_ERROR" | "AD_NETWORK_ERROR" | "AD_NOT_AVAILABLE";
    }
  | {
      type: "rewarded";
      result: "AD_REWARDED" | "AD_CLOSED" | "AD_DISPLAY_ERROR" | "AD_NETWORK_ERROR" | "AD_NOT_AVAILABLE" | "ADS_NOT_SUPPORTED" | "USER_UNAUTHENTICATED";
      adId?: string;
    };

type IsAdReadyResponse = {
  type: "interstitial" | "rewarded";
  ready: boolean;
};

type RequestAdResponse = {
  type: "interstitial" | "rewarded";
  result: "AD_LOADED" | "AD_FAILED_TO_LOAD" | "AD_NOT_AVAILABLE" | "ADS_NOT_SUPPORTED";
};

type OpenUrlError = "Failed to open URL" | "No minimal requirements" | "Unexpected error";

export interface PiAdsHook {
  adNetworkStatus: AdNetworkStatus;
  adNetworkSupported: boolean;
  isAdReady: (adType: AdType) => Promise<IsAdReadyResponse>;
  showAd: (adType: AdType) => Promise<ShowAdResponse>;
  requestAd: (adType: AdType) => Promise<RequestAdResponse>;
  showInterstitialAd: () => Promise<ShowAdResponse>;
  showRewardedAd: () => Promise<ShowAdResponse>;
  openUrlInSystemBrowser: (url: string) => Promise<void>;
}

export function usePiAds(): PiAdsHook {
  const [adNetworkStatus, setAdNetworkStatus] = useState<AdNetworkStatus>("checking");
  const adNetworkSupported = adNetworkStatus === "supported";

  useEffect(() => {
    let cancelled = false;

    const checkAdNetworkSupport = async () => {
      try {
        // The provider initializes the SDK asynchronously; wait for it before feature detection.
        for (let attempt = 0; attempt < 60 && !piSDK.isInitialized(); attempt++) {
          await new Promise(resolve => setTimeout(resolve, 100));
        }

        if (cancelled) {
          return;
        }

        if (!piSDK.isInitialized() || !window.Pi) {
          setAdNetworkStatus("unavailable");
          return;
        }

        const nativeFeatures = await window.Pi.nativeFeaturesList();
        const status = getAdNetworkStatus(piSDK.isInitialized(), nativeFeatures);
        if (!cancelled) setAdNetworkStatus(status);

        console.log('Ad network browser support:', status === "supported");
      } catch (error) {
        console.error('Error checking ad network support:', error);
        if (!cancelled) setAdNetworkStatus("unavailable");
      }
    };

    checkAdNetworkSupport();
    return () => {
      cancelled = true;
    };
  }, []);

  const isAdReady = async (adType: AdType): Promise<IsAdReadyResponse> => {
    try {
      if (!piSDK.isInitialized() || !window.Pi || !window.Pi.Ads) {
        return { type: adType, ready: false };
      }
      
      const response = await window.Pi.Ads.isAdReady(adType);
      return response;
    } catch (error) {
      console.error(`Error checking if ${adType} ad is ready:`, error);
      return { type: adType, ready: false };
    }
  };

  const showAd = async (adType: AdType): Promise<ShowAdResponse> => {
    try {
      if (!piSDK.isInitialized() || !window.Pi || !window.Pi.Ads) {
        return { type: adType, result: "AD_NETWORK_ERROR" };
      }
      
      const response = await window.Pi.Ads.showAd(adType);
      return response;
    } catch (error) {
      console.error(`Error showing ${adType} ad:`, error);
      return { type: adType, result: "AD_NETWORK_ERROR" };
    }
  };

  const requestAd = async (adType: AdType): Promise<RequestAdResponse> => {
    try {
      if (!piSDK.isInitialized() || !window.Pi || !window.Pi.Ads) {
        return {
          type: adType,
          result: adNetworkStatus === "unsupported" ? "ADS_NOT_SUPPORTED" : "AD_NOT_AVAILABLE",
        };
      }
      
      const response = await window.Pi.Ads.requestAd(adType);
      return response;
    } catch (error) {
      console.error(`Error requesting ${adType} ad:`, error);
      // Return a consistent error response
      return { type: adType, result: "AD_NOT_AVAILABLE" };
    }
  };

  const openUrlInSystemBrowser = async (url: string): Promise<void> => {
    try {
      if (!piSDK.isInitialized() || !window.Pi || !window.Pi.openUrlInSystemBrowser) {
        throw new Error("Pi SDK not initialized or openUrlInSystemBrowser not supported");
      }
      
      await window.Pi.openUrlInSystemBrowser(url);
    } catch (error) {
      console.error(`Error opening URL in system browser:`, error);
      throw error;
    }
  };

  // Advanced usage pattern for interstitial ads
  const showInterstitialAd = async (): Promise<ShowAdResponse> => {
    try {
      if (!adNetworkSupported) {
        return {
          type: "interstitial",
          result: adNetworkStatus === "unavailable" || adNetworkStatus === "checking"
            ? "AD_NETWORK_ERROR"
            : "AD_NOT_AVAILABLE",
        };
      }

      // Check if ad is ready first
      const isAdReadyResponse = await isAdReady('interstitial');
      
      if (isAdReadyResponse.ready === true) {
        return await showAd('interstitial');
      }
      
      // If not ready, try to request a new ad
      const requestAdResponse = await requestAd('interstitial');
      
      if (requestAdResponse.result !== 'AD_LOADED') {
        // Map request result to showAd result
        let result: "AD_CLOSED" | "AD_DISPLAY_ERROR" | "AD_NETWORK_ERROR" | "AD_NOT_AVAILABLE" = "AD_NOT_AVAILABLE";
        if (requestAdResponse.result === "AD_FAILED_TO_LOAD") {
          result = "AD_DISPLAY_ERROR";
        } else if (requestAdResponse.result === "AD_NOT_AVAILABLE") {
          result = "AD_NOT_AVAILABLE";
        }
        return { type: "interstitial", result };
      }
      
      // Show the ad after successfully requesting it
      return await showAd('interstitial');
    } catch (error) {
      console.error('Error in showInterstitialAd:', error);
      return { type: "interstitial", result: "AD_NETWORK_ERROR" };
    }
  };

  // Advanced usage pattern for rewarded ads
  const showRewardedAd = async (): Promise<ShowAdResponse> => {
    try {
      if (adNetworkStatus === "unsupported") {
        return { type: "rewarded", result: "ADS_NOT_SUPPORTED" };
      }
      if (adNetworkStatus !== "supported") {
        return { type: "rewarded", result: "AD_NETWORK_ERROR" };
      }

      // Check if ad is ready first
      const isAdReadyResponse = await isAdReady('rewarded');

      if (isAdReadyResponse.ready === false) {
        // If not ready, request a new ad
        const requestAdResponse = await requestAd('rewarded');

        // Per Pi docs: if requestAd returns ADS_NOT_SUPPORTED, show update modal
        if (requestAdResponse.result === 'ADS_NOT_SUPPORTED') {
          return { type: "rewarded" as const, result: "ADS_NOT_SUPPORTED" as const };
        }

        if (requestAdResponse.result !== 'AD_LOADED') {
          return { type: "rewarded" as const, result: "AD_NOT_AVAILABLE" as const };
        }
      }

      // Show the rewarded ad
      return await showAd('rewarded');
    } catch (error) {
      console.error('Error in showRewardedAd:', error);
      return { type: "rewarded", result: "AD_NETWORK_ERROR" };
    }
  };

  return {
    adNetworkStatus,
    adNetworkSupported,
    isAdReady,
    showAd,
    requestAd,
    showInterstitialAd,
    showRewardedAd,
    openUrlInSystemBrowser,
  };
}