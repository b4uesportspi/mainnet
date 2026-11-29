import { useQuery } from '@tanstack/react-query';
import type { PiPrice } from '@/types/pi-network';
import { piStorage } from '@/lib/pi-storage';

export function usePiPrice() {
  return useQuery<PiPrice>({
    queryKey: ['/api/pi-price'],
    initialData: () => {
      // Stale-While-Revalidate: load immediately from Pi device local storage
      return piStorage.getCachedData<PiPrice>('pi_price', 60000) || undefined;
    },
    queryFn: async () => {
      try {
        console.log('Fetching Pi price from /api/pi-price');
        const response = await fetch('/api/pi-price');
        if (!response.ok) {
          console.warn('Failed to fetch Pi price from server, using local fallback:', response.status);
          const cached = piStorage.getCachedData<PiPrice>('pi_price', 60000);
          if (cached) return cached;
          return { price: 0.21, lastUpdated: new Date().toISOString() as any };
        }
        const data = await response.json();
        // Persist in non-critical local device storage
        piStorage.setCachedData('pi_price', data, 60000);
        return data;
      } catch (err) {
        console.warn('Network error fetching Pi price, using fallback:', err);
        const cached = piStorage.getCachedData<PiPrice>('pi_price', 60000);
        if (cached) return cached;
        return { price: 0.21, lastUpdated: new Date().toISOString() as any };
      }
    },
    refetchInterval: 60_000,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
}