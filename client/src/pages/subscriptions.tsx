import { useEffect } from 'react';
import { useLocation } from 'wouter';
import { piStorage } from '@/lib/pi-storage';

export default function Subscriptions() {
  const [, setLocation] = useLocation();

  useEffect(() => {
    piStorage.setUiPreference('active_section', 'tournaments');
    setLocation('/dashboard');
  }, [setLocation]);

  return (
    <div className="min-h-screen bg-slate-950 flex items-center justify-center text-white p-4">
      <div className="flex flex-col items-center gap-3 text-center">
        <div className="w-8 h-8 border-2 border-cyan-400 border-t-transparent rounded-full animate-spin" />
        <p className="text-sm text-slate-300 font-medium">Redirecting to Tournament Passes...</p>
      </div>
    </div>
  );
}
