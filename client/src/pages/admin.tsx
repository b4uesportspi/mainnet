import { useState, useEffect } from 'react';
import { useLocation } from 'wouter';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { useToast } from '@/hooks/use-toast';
import { motion } from 'framer-motion';
import {
  Activity,
  DollarSign,
  Minimize2,
  Maximize2,
  ZoomIn,
  ZoomOut,
  Download,
  Package,
  Search,
  ShieldCheck,
  TrendingUp,
  Trophy,
  Users,
  X,
  FileText,
  ExternalLink,
  Megaphone,
} from 'lucide-react';

import AnimatedPage from '@/components/animated-page';
import { apiRequest } from '@/lib/queryClient';
import TournamentManagement from '@/components/admin/tournament-management';
import TournamentResults from '@/components/admin/tournament-results';
import PayoutApprovals from '@/components/admin/payout-approvals';
import AdvertisementReview from '@/components/admin/advertisement-review';
import { usePiNetwork } from '@/hooks/use-pi-network';
import { piStorage } from '@/lib/pi-storage';
import AdminLoginModal from '@/components/admin-login-modal';

interface AdminUser {
  id: string;
  username: string;
  email: string;
  phone: string;
  country: string;
  totalSpent: number;
  transactionCount: number;
  isActive: boolean;
}

interface AdminTransaction {
  id: string;
  user: { username: string; email: string };
  package: { name: string; game: string };
  piAmount: string;
  usdAmount: string;
  status: string;
  createdAt: string;
  paymentId: string;
  txid?: string;
  proofUrl?: string | null;
  proofType?: string | null;
  proofNotes?: string | null;
  metadata?: any;
}

interface AdminPackage {
  id: string;
  game: string;
  name: string;
  inGameAmount: number;
  usdtValue: string;
  isActive: boolean;
}

const adminTabs = [
  { value: 'transactions', label: 'Transactions', icon: Activity },
  { value: 'packages', label: 'Packages', icon: Package },
  { value: 'tournaments', label: 'Tournaments', icon: TrendingUp },
  { value: 'payouts', label: 'Payouts', icon: DollarSign },
  { value: 'users', label: 'Users', icon: Users },
  { value: 'results', label: 'Results', icon: Trophy },
  { value: 'advertisements', label: 'Advertisements', icon: Megaphone },
];

export default function AdminPanel() {
  const { user, isLoading } = usePiNetwork();
  const [, setLocation] = useLocation();
  const [activeTab, setActiveTab] = useState('transactions');
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedProofTx, setSelectedProofTx] = useState<AdminTransaction | null>(null);
  const [isFullscreenProofOpen, setIsFullscreenProofOpen] = useState(false);
  const [proofZoom, setProofZoom] = useState(1);
  const [adminToken, setAdminToken] = useState<string | null>(() => {
    return piStorage.getItem('admin_token') || (typeof localStorage !== 'undefined' ? localStorage.getItem('admin_token') : null);
  });
  const { toast } = useToast();
  const queryClient = useQueryClient();

  // Helper to extract proof URL safely from top-level or metadata
  const getProofUrl = (tx?: AdminTransaction | null) => {
    if (!tx) return null;
    return tx.proofUrl || tx.metadata?.paymentProof?.url || null;
  };

  const getProofType = (tx?: AdminTransaction | null) => {
    if (!tx) return 'image';
    const url = getProofUrl(tx);
    return tx.proofType || tx.metadata?.paymentProof?.type || (url?.startsWith('data:video') || url?.includes('video') ? 'video' : 'image');
  };

  const getProofNotes = (tx?: AdminTransaction | null) => {
    if (!tx) return null;
    return tx.proofNotes || tx.metadata?.paymentProof?.notes || null;
  };

  // Close full screen viewer on Escape key
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isFullscreenProofOpen) {
        setIsFullscreenProofOpen(false);
        setProofZoom(1);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isFullscreenProofOpen]);

  // Download proof file helper
  const downloadProof = (url: string, tx: AdminTransaction) => {
    if (!url) return;
    const isVideo = getProofType(tx).startsWith('video') || url.includes('video');
    const ext = isVideo ? 'mp4' : 'png';
    const filename = `proof-${tx.paymentId ? tx.paymentId.slice(0, 8) : tx.id || 'transaction'}.${ext}`;

    if (url.startsWith('data:')) {
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      return;
    }

    fetch(url)
      .then(res => res.blob())
      .then(blob => {
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(blobUrl);
      })
      .catch(() => {
        window.open(url, '_blank');
      });
  };

  // Reliable open in new tab helper using Blob URLs for data URIs and full HTML viewer fallback
  const openProofInNewTab = (url: string, txType?: string) => {
    if (!url) return;
    const isVideo = txType?.startsWith('video') || url.startsWith('data:video') || /\.(mp4|webm|ogg|mov)(\?|$)/i.test(url);

    // If it's a data URL, convert to Blob URL so modern browsers natively open without blocking
    if (url.startsWith('data:')) {
      try {
        const arr = url.split(',');
        const mimeMatch = arr[0].match(/:(.*?);/);
        const mime = mimeMatch ? mimeMatch[1] : (isVideo ? 'video/mp4' : 'image/png');
        const bstr = atob(arr[1]);
        let n = bstr.length;
        const u8arr = new Uint8Array(n);
        while (n--) {
          u8arr[n] = bstr.charCodeAt(n);
        }
        const blob = new Blob([u8arr], { type: mime });
        const blobUrl = URL.createObjectURL(blob);
        const win = window.open(blobUrl, '_blank');
        if (win) return;
      } catch (e) {
        console.error('Failed to convert data URL to blob', e);
      }
    }

    // Fallback or external URL: write valid HTML5 viewer and close document
    try {
      const win = window.open('', '_blank');
      if (win) {
        win.document.open();
        win.document.write(`
          <!DOCTYPE html>
          <html lang="en">
          <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Payment Proof Verification</title>
            <style>
              * { box-sizing: border-box; }
              html, body {
                margin: 0;
                padding: 0;
                width: 100%;
                height: 100%;
                background-color: #0b0f19;
                color: #fff;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
                display: flex;
                flex-direction: column;
                align-items: center;
                justify-content: center;
                overflow: auto;
              }
              .header {
                position: fixed;
                top: 0;
                left: 0;
                right: 0;
                padding: 12px 20px;
                background: rgba(15, 23, 42, 0.95);
                border-bottom: 1px solid rgba(255, 255, 255, 0.1);
                display: flex;
                justify-content: space-between;
                align-items: center;
                z-index: 10;
              }
              .title { font-size: 14px; font-weight: 700; color: #38bdf8; }
              .media-container {
                width: 100%;
                height: 100%;
                display: flex;
                align-items: center;
                justify-content: center;
                padding: 70px 20px 20px 20px;
              }
              img, video {
                max-width: 95vw;
                max-height: 88vh;
                object-fit: contain;
                border-radius: 8px;
                box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.6);
              }
            </style>
          </head>
          <body>
            <div class="header">
              <span class="title">Payment Proof Verification</span>
              <a href="${url}" download="payment-proof" style="color:#38bdf8; text-decoration:none; font-size:12px; font-weight:600; padding:6px 12px; background:rgba(56,189,248,0.15); border-radius:6px; border:1px solid rgba(56,189,248,0.3);">Download Proof</a>
            </div>
            <div class="media-container">
              ${isVideo 
                ? `<video src="${url}" controls autoplay playsinline></video>`
                : `<img src="${url}" alt="Payment Proof" />`
              }
            </div>
          </body>
          </html>
        `);
        win.document.close();
        return;
      }
    } catch (err) {
      console.error('Failed to open window', err);
    }

    // Direct open as last resort
    window.open(url, '_blank');
  };

  const isAuthorized = Boolean(user?.isAdmin || adminToken);

  const { data: users } = useQuery<AdminUser[]>({
    queryKey: ['/api/admin/users'],
    enabled: isAuthorized && activeTab === 'users',
  });

  const { data: transactions } = useQuery<AdminTransaction[]>({
    queryKey: ['/api/admin/transactions'],
    enabled: isAuthorized && activeTab === 'transactions',
  });

  const { data: packages } = useQuery<AdminPackage[]>({
    queryKey: ['/api/admin/packages'],
    enabled: isAuthorized && activeTab === 'packages',
  });

  const updatePackageMutation = useMutation({
    mutationFn: async ({ id, data }: { id: string; data: Partial<AdminPackage> }) => {
      const response = await apiRequest('PUT', `/api/admin/packages/${id}`, data);
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/admin/packages'] });
      toast({ title: 'Package updated' });
    },
    onError: () => {
      toast({ title: 'Update failed', variant: 'destructive' });
    },
  });

  const togglePackageStatus = (pkg: AdminPackage) => {
    updatePackageMutation.mutate({ id: pkg.id, data: { isActive: !pkg.isActive } });
  };

  const statusBadge = (status: string) => {
    const map: Record<string, string> = {
      completed: 'bg-emerald-500/20 text-emerald-400 border-emerald-500/30',
      pending: 'bg-amber-500/20 text-amber-400 border-amber-500/30',
      failed: 'bg-red-500/20 text-red-400 border-red-500/30',
      cancelled: 'bg-slate-500/20 text-slate-400 border-slate-500/30',
    };
    return map[status] ?? 'bg-blue-500/20 text-blue-400 border-blue-500/30';
  };

  const filteredUsers = (users ?? []).filter((u) => {
    const term = searchTerm.toLowerCase();
    const uname = String(u?.username || '').toLowerCase();
    const uemail = String(u?.email || '').toLowerCase();
    return uname.includes(term) || uemail.includes(term);
  });

  const transactionCounts = (transactions ?? []).reduce<Record<string, number>>((acc, tx) => {
    const s = String(tx?.status || 'unknown').toLowerCase();
    acc[s] = (acc[s] ?? 0) + 1;
    return acc;
  }, {});
  const activePackageCount = (packages ?? []).filter((pkg) => pkg.isActive).length;
  const inactivePackageCount = (packages ?? []).length - activePackageCount;

  if (isLoading && !adminToken) {
    return (
      <div className="min-h-screen bg-slate-950 flex items-center justify-center">
        <div className="text-center space-y-3">
          <div className="w-10 h-10 border-2 border-red-500/50 border-t-red-400 rounded-full animate-spin mx-auto" />
          <p className="text-slate-500 text-sm">Loading admin panel...</p>
        </div>
      </div>
    );
  }

  if (!isAuthorized) {
    return (
      <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center p-4">
        <div className="w-full max-w-md">
          <AdminLoginModal
            onLogin={(token) => {
              piStorage.setItem('admin_token', token);
              setAdminToken(token);
              queryClient.invalidateQueries({ queryKey: ['/api/admin'] });
            }}
          />
          <div className="text-center mt-4">
            <Button
              variant="ghost"
              size="sm"
              className="text-slate-400 hover:text-white"
              onClick={() => setLocation('/dashboard')}
            >
              Return to Dashboard
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const adminTabDescriptions: Record<string, string> = {
    transactions: 'Review and manage completed and pending transaction flows.',
    packages: 'Configure packages, pricing and availability.',
    tournaments: 'Schedule matches, lobbies, and tournament details.',
    payouts: 'Approve payout requests and monitor disbursements.',
    users: 'Search, filter, and manage user accounts quickly.',
    results: 'Submit match results and auto-generate arena rankings.',
    advertisements: 'Review paid video promotions before publishing them in the community feed.',
  };

  return (
    <AnimatedPage className="min-h-screen bg-slate-950 text-white" data-testid="admin-panel">
      <div className="fixed top-0 left-0 w-[500px] h-[500px] rounded-full bg-red-600/5 blur-[160px] pointer-events-none" />
      <div className="fixed bottom-0 right-0 w-[400px] h-[400px] rounded-full bg-violet-600/5 blur-[140px] pointer-events-none" />

      <div className="relative z-10 max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
        <motion.div
          initial={{ opacity: 0, y: -16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4 }}
          className="sticky top-0 z-30 -mx-4 sm:-mx-6 lg:-mx-8 px-4 sm:px-6 lg:px-8 py-4 border-b border-slate-800/80 bg-slate-950/90 backdrop-blur-xl"
        >
          <div className="flex items-center gap-4">
            <div className="w-11 h-11 rounded-xl bg-red-500/15 border border-red-500/30 flex items-center justify-center flex-shrink-0">
              <ShieldCheck className="w-5 h-5 text-red-400" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-3">
                <h1 className="text-xl sm:text-2xl font-black tracking-tight text-white">Admin Dashboard</h1>
                <span className="hidden sm:flex items-center gap-1.5 text-[11px] font-bold text-red-400 bg-red-500/10 border border-red-500/25 px-2.5 py-1 rounded-full">
                  <span className="w-1.5 h-1.5 rounded-full bg-red-400 animate-pulse" />
                  LIVE
                </span>
              </div>
              <p className="text-xs sm:text-sm text-slate-500 mt-0.5 truncate">B4U Esports owner operations</p>
            </div>
            <div className="ml-auto flex items-center gap-2">
              {adminToken && (
                <Button
                  variant="outline"
                  className="h-9 gap-1.5 rounded-xl border-red-500/40 text-red-300 hover:bg-red-500/20 px-3 text-xs font-semibold"
                  onClick={() => {
                    piStorage.removeItem('admin_token');
                    setAdminToken(null);
                    setLocation('/dashboard');
                  }}
                >
                  Logout
                </Button>
              )}
              <Button
                variant="outline"
                className="h-9 gap-2 rounded-xl border-slate-700 bg-slate-900/70 px-3 text-slate-300 hover:bg-slate-800 hover:text-white"
                onClick={() => setLocation('/dashboard')}
                data-testid="admin-minimize-button"
              >
                <Minimize2 className="h-4 w-4" />
                <span className="hidden sm:inline">Minimize</span>
              </Button>
              <Button
                className="h-9 gap-2 rounded-xl bg-red-600 px-3 text-white hover:bg-red-500"
                onClick={() => setLocation('/dashboard')}
                data-testid="admin-close-button"
              >
                <X className="h-4 w-4" />
                <span className="hidden sm:inline">Close</span>
              </Button>
            </div>
          </div>
        </motion.div>



        <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4, delay: 0.1 }}> 
          <div className="grid grid-cols-2 gap-3.5 sm:gap-6 mx-auto w-full max-w-7xl lg:grid-cols-3">
            {adminTabs.map(({ value, label, icon: Icon }) => (
              <motion.button
                key={value}
                type="button"
                onClick={() => setActiveTab(value)}
                whileHover={{
                  y: -6,
                  scale: 1.025,
                  transition: { type: 'spring', stiffness: 300, damping: 15 }
                }}
                whileTap={{ scale: 0.97 }}
                transition={{ type: 'spring', stiffness: 300, damping: 15 }}
                className={`group relative flex w-full min-h-[145px] sm:min-h-[180px] min-w-0 flex-col justify-between overflow-hidden rounded-2xl sm:rounded-[2rem] border p-3.5 sm:p-5 text-left text-white transition-all duration-300 focus:outline-none focus:ring-2 focus:ring-cyan-400/30 focus:ring-offset-2 focus:ring-offset-slate-950 ${
                  activeTab === value
                    ? 'border-cyan-400 bg-slate-900/90 shadow-[0_0_30px_rgba(34,211,238,0.25),inset_0_0_15px_rgba(34,211,238,0.1)]'
                    : 'border-slate-800 bg-gradient-to-br from-slate-950 via-slate-900/95 to-slate-950 hover:border-cyan-500/40 hover:shadow-[0_0_20px_rgba(34,211,238,0.15)]'
                }`}
                data-testid={`admin-button-${value}`}
              >
                {/* Futuristic Ambient Glowing Elements */}
                <div className="absolute right-0 top-0 h-24 w-24 sm:h-36 sm:w-36 rounded-full bg-cyan-500/5 blur-2xl pointer-events-none transition-all duration-500 group-hover:bg-cyan-500/15 group-hover:scale-110" />
                <div className="absolute left-0 bottom-0 h-16 w-16 sm:h-24 sm:w-24 rounded-full bg-blue-500/5 blur-xl pointer-events-none transition-all duration-500 group-hover:bg-blue-500/15 group-hover:scale-110" />

                {/* Micro diagonal line decoration for esports dashboard vibe */}
                <div className="absolute top-0 right-0 w-8 h-[1px] bg-cyan-500/20 transform rotate-45 translate-x-2 translate-y-2 group-hover:bg-cyan-400/40 transition-colors" />
                <div className="absolute bottom-0 left-0 w-8 h-[1px] bg-blue-500/20 transform rotate-45 -translate-x-2 -translate-y-2 group-hover:bg-blue-400/40 transition-colors" />

                <div className="relative flex flex-col sm:flex-row items-start gap-3 sm:gap-4 h-full w-full">
                  <span className="relative flex h-10 w-10 sm:h-14 sm:w-14 flex-shrink-0 items-center justify-center rounded-full bg-white/5 border border-white/10 shadow-[0_0_15px_rgba(34,211,238,0.15)] backdrop-blur-md transition-all duration-300 group-hover:border-cyan-400/30 group-hover:shadow-[0_0_20px_rgba(34,211,238,0.35)]">
                    <span className="absolute inset-0 rounded-full bg-cyan-400/5 blur-md group-hover:bg-cyan-400/15 group-hover:blur-lg animate-pulse" />
                    <Icon className="relative h-5 w-5 sm:h-7 sm:w-7 text-cyan-300 drop-shadow-[0_0_5px_rgba(34,211,238,0.7)] group-hover:scale-110 group-hover:text-cyan-200 group-hover:drop-shadow-[0_0_8px_rgba(34,211,238,0.9)] transition-all duration-300" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm sm:text-lg font-bold sm:font-black tracking-tight text-white group-hover:text-cyan-200 transition-colors duration-300">{label}</p>
                    <p className="mt-1 sm:mt-2 text-[10px] sm:text-xs leading-normal sm:leading-relaxed text-slate-400 line-clamp-2 sm:line-clamp-none max-w-xs">{adminTabDescriptions[value]}</p>
                  </div>
                </div>

                <div className="relative w-full mt-4 sm:mt-5 flex items-center justify-between gap-3 border-t border-slate-800/60 pt-2.5 sm:pt-3">
                  <span className="hidden sm:inline-block rounded-full border border-cyan-400/10 bg-slate-950/75 px-3 py-1 text-[9px] uppercase tracking-[0.2em] font-medium text-slate-400 group-hover:border-cyan-400/20 group-hover:text-cyan-300 transition-all duration-300">
                    Futuristic View
                  </span>

                  <div className="flex items-center gap-1.5 ml-auto sm:ml-0">
                    <span className={`w-1.5 h-1.5 rounded-full ${
                      activeTab === value
                        ? 'bg-cyan-400 shadow-[0_0_8px_rgba(34,211,238,0.8)] animate-pulse'
                        : 'bg-slate-500'
                    } transition-all duration-300`} />
                    <span className={`text-[9px] sm:text-[10px] font-bold uppercase tracking-[0.15em] sm:tracking-[0.25em] ${
                      activeTab === value ? 'text-cyan-300' : 'text-slate-400 group-hover:text-cyan-300'
                    } transition-colors duration-300`}>
                      {activeTab === value ? 'Active' : 'Tap to View'}
                    </span>
                  </div>
                </div>
              </motion.button>
            ))}
          </div>
          <Tabs value={activeTab} onValueChange={setActiveTab} className="w-full">
            <TabsList className="hidden" />

            <TabsContent value="transactions">
              <div className="rounded-[2rem] border border-cyan-400/20 bg-[radial-gradient(circle_at_top_left,_rgba(56,189,248,0.16),_transparent_40%),_linear-gradient(135deg,_rgba(15,23,42,0.92),_rgba(15,23,42,0.78))] shadow-[0_24px_90px_-42px_rgba(56,189,248,0.35)] backdrop-blur-xl overflow-hidden" data-testid="transactions-management">
                <div className="flex flex-col gap-3 p-5 border-b border-cyan-400/20 sm:flex-row sm:items-center sm:justify-between">
                  <h2 className="font-bold text-white flex items-center gap-2"><Activity className="w-4 h-4 text-cyan-300" /> Transaction Management</h2>
                  <div className="flex flex-wrap gap-2">
                    {['completed', 'pending', 'failed', 'cancelled'].map((status) => (
                      <span key={status} className={`text-xs font-bold px-2.5 py-1 rounded-full border ${statusBadge(status)}`}>
                        {status}: {transactionCounts[status] ?? 0}
                      </span>
                    ))}
                  </div>
                </div>
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow className="border-slate-800 hover:bg-transparent">
                        <TableHead className="text-slate-500 text-xs">User</TableHead>
                        <TableHead className="text-slate-500 text-xs">Package</TableHead>
                        <TableHead className="text-slate-500 text-xs">Amount</TableHead>
                        <TableHead className="text-slate-500 text-xs">Status</TableHead>
                        <TableHead className="text-slate-500 text-xs">Date</TableHead>
                        <TableHead className="text-slate-500 text-xs">Payment ID</TableHead>
                        <TableHead className="text-slate-500 text-xs">Proof</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {(transactions ?? []).map((tx) => (
                        <TableRow key={tx.id} className="border-slate-800 hover:bg-slate-800/40" data-testid={`transaction-row-${tx.id}`}>
                          <TableCell>
                            <p className="font-semibold text-white text-sm">{tx?.user?.username || 'User'}</p>
                            <p className="text-xs text-slate-500">{tx?.user?.email || 'No email'}</p>
                          </TableCell>
                          <TableCell>
                            <p className="font-semibold text-white text-sm">{tx?.package?.name || 'Package'}</p>
                            <p className="text-xs text-slate-500">{tx?.package?.game || 'N/A'}</p>
                          </TableCell>
                          <TableCell className="font-mono text-emerald-400 text-sm">{tx?.piAmount || '0'} Pi</TableCell>
                          <TableCell>
                            <span className={`text-xs font-bold px-2 py-1 rounded-full border ${statusBadge(tx?.status || 'pending')}`}>{tx?.status || 'pending'}</span>
                          </TableCell>
                          <TableCell className="text-slate-400 text-sm">{tx?.createdAt ? new Date(tx.createdAt).toLocaleDateString() : 'N/A'}</TableCell>
                          <TableCell className="font-mono text-xs text-slate-500">{tx?.paymentId ? String(tx.paymentId).slice(0, 8) : tx?.id ? String(tx.id).slice(0, 8) : 'N/A'}...</TableCell>
                          <TableCell>
                            {(() => {
                              const proofUrl = getProofUrl(tx);
                              if (proofUrl) {
                                return (
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    onClick={() => {
                                      setSelectedProofTx({
                                        ...tx,
                                        proofUrl,
                                        proofType: getProofType(tx),
                                        proofNotes: getProofNotes(tx),
                                      });
                                    }}
                                    className="h-7 px-2.5 text-xs border-cyan-500/40 text-cyan-300 hover:bg-cyan-500/20 flex items-center gap-1.5"
                                  >
                                    <FileText className="w-3.5 h-3.5 text-cyan-400" />
                                    View Proof
                                  </Button>
                                );
                              }
                              return <span className="text-xs text-slate-500 italic">None</span>;
                            })()}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </div>
            </TabsContent>

            <TabsContent value="packages">
              <div className="rounded-[2rem] border border-cyan-400/20 bg-[radial-gradient(circle_at_top_left,_rgba(56,189,248,0.16),_transparent_40%),_linear-gradient(135deg,_rgba(15,23,42,0.92),_rgba(15,23,42,0.78))] shadow-[0_24px_90px_-42px_rgba(56,189,248,0.35)] backdrop-blur-xl overflow-hidden" data-testid="packages-management">
                <div className="flex flex-col gap-3 p-5 border-b border-cyan-400/20 sm:flex-row sm:items-center sm:justify-between">
                  <h2 className="font-bold text-white flex items-center gap-2"><Package className="w-4 h-4 text-cyan-300" /> Package Management</h2>
                  <div className="flex gap-2">
                    <span className="text-xs font-bold px-2.5 py-1 rounded-full border bg-emerald-500/15 text-emerald-400 border-emerald-500/30">Active: {activePackageCount}</span>
                    <span className="text-xs font-bold px-2.5 py-1 rounded-full border bg-red-500/15 text-red-400 border-red-500/30">Inactive: {inactivePackageCount}</span>
                  </div>
                </div>
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow className="border-slate-800 hover:bg-transparent">
                        <TableHead className="text-slate-500 text-xs">Game</TableHead>
                        <TableHead className="text-slate-500 text-xs">Package</TableHead>
                        <TableHead className="text-slate-500 text-xs">Amount</TableHead>
                        <TableHead className="text-slate-500 text-xs">USDT</TableHead>
                        <TableHead className="text-slate-500 text-xs">Status</TableHead>
                        <TableHead className="text-slate-500 text-xs">Action</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {(packages ?? []).map((pkg) => (
                        <TableRow key={pkg.id} className="border-slate-800 hover:bg-slate-800/40" data-testid={`package-row-${pkg.id}`}>
                          <TableCell>
                            <span className="text-xs font-bold px-2 py-1 rounded-full bg-slate-700 text-slate-300 border border-slate-600">{pkg.game}</span>
                          </TableCell>
                          <TableCell className="font-semibold text-white text-sm">{pkg.name}</TableCell>
                          <TableCell className="text-slate-300 text-sm">{pkg.inGameAmount}</TableCell>
                          <TableCell className="text-slate-300 text-sm">${pkg.usdtValue}</TableCell>
                          <TableCell>
                            <span className={`text-xs font-bold px-2 py-1 rounded-full border ${pkg.isActive ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30' : 'bg-red-500/15 text-red-400 border-red-500/30'}`}>
                              {pkg.isActive ? 'Active' : 'Inactive'}
                            </span>
                          </TableCell>
                          <TableCell>
                            <Button
                              size="sm"
                              onClick={() => togglePackageStatus(pkg)}
                              disabled={updatePackageMutation.isPending}
                              className={`text-xs rounded-lg ${pkg.isActive ? 'bg-red-500/20 text-red-400 hover:bg-red-500/30 border border-red-500/30' : 'bg-emerald-500/20 text-emerald-400 hover:bg-emerald-500/30 border border-emerald-500/30'}`}
                              data-testid={`toggle-package-${pkg.id}`}
                            >
                              {pkg.isActive ? 'Disable' : 'Enable'}
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </div>
            </TabsContent>

            <TabsContent value="tournaments">
              <TournamentManagement />
            </TabsContent>

            <TabsContent value="results">
              <TournamentResults />
            </TabsContent>

            <TabsContent value="payouts">
              <PayoutApprovals />
            </TabsContent>

            <TabsContent value="advertisements">
              <AdvertisementReview />
            </TabsContent>

            <TabsContent value="users">
              <div className="rounded-[2rem] border border-cyan-400/20 bg-[radial-gradient(circle_at_top_left,_rgba(56,189,248,0.16),_transparent_40%),_linear-gradient(135deg,_rgba(15,23,42,0.92),_rgba(15,23,42,0.78))] shadow-[0_24px_90px_-42px_rgba(56,189,248,0.35)] backdrop-blur-xl overflow-hidden" data-testid="users-management">
                <div className="flex flex-col gap-4 p-5 border-b border-cyan-400/20 sm:flex-row sm:items-center sm:justify-between">
                  <h2 className="font-bold text-white flex items-center gap-2"><Users className="w-4 h-4 text-cyan-300" /> User Management</h2>
                  <div className="relative">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-500" />
                    <Input
                      placeholder="Search users..."
                      value={searchTerm}
                      onChange={(e) => setSearchTerm(e.target.value)}
                      className="pl-8 w-52 bg-slate-800 border-slate-700 text-sm text-white placeholder:text-slate-500 rounded-lg"
                      data-testid="search-users"
                    />
                  </div>
                </div>
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow className="border-slate-800 hover:bg-transparent">
                        <TableHead className="text-slate-500 text-xs">Username</TableHead>
                        <TableHead className="text-slate-500 text-xs">Email</TableHead>
                        <TableHead className="text-slate-500 text-xs">Country</TableHead>
                        <TableHead className="text-slate-500 text-xs">Spent</TableHead>
                        <TableHead className="text-slate-500 text-xs">Txns</TableHead>
                        <TableHead className="text-slate-500 text-xs">Status</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredUsers.map((u) => (
                        <TableRow key={u.id} className="border-slate-800 hover:bg-slate-800/40" data-testid={`user-row-${u.id}`}>
                          <TableCell className="font-semibold text-white">{u?.username || 'User'}</TableCell>
                          <TableCell className="text-slate-400 text-sm">{u?.email || 'None'}</TableCell>
                          <TableCell className="text-slate-400 text-sm">{u?.country || 'N/A'}</TableCell>
                          <TableCell className="font-mono text-emerald-400 text-sm">{Number(u?.totalSpent || 0).toFixed(1)} Pi</TableCell>
                          <TableCell className="text-slate-300 text-sm">{u?.transactionCount || 0}</TableCell>
                          <TableCell>
                            <span className={`text-xs font-bold px-2 py-1 rounded-full border ${u?.isActive ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30' : 'bg-red-500/15 text-red-400 border-red-500/30'}`}>
                              {u?.isActive ? 'Active' : 'Inactive'}
                            </span>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </div>
            </TabsContent>
          </Tabs>
        </motion.div>
      </div>

      {/* Proof Preview Dialog for Admin */}
      <Dialog 
        open={!!selectedProofTx} 
        onOpenChange={(open) => {
          if (!open) {
            setSelectedProofTx(null);
            setIsFullscreenProofOpen(false);
            setProofZoom(1);
          }
        }}
      >
        <DialogContent className="w-[95vw] sm:w-[90vw] max-w-xl max-h-[85vh] sm:max-h-[88vh] bg-slate-900 border border-slate-700 text-white p-3.5 sm:p-5 flex flex-col overflow-hidden shadow-2xl rounded-2xl">
          <DialogHeader className="shrink-0 pb-2 border-b border-slate-800">
            <DialogTitle className="flex items-center gap-2 text-base sm:text-lg text-cyan-300">
              <FileText className="w-5 h-5 shrink-0" />
              <span className="truncate">Payment Proof Verification</span>
            </DialogTitle>
            <DialogDescription className="text-slate-400 text-xs truncate">
              Transaction #{selectedProofTx?.paymentId || selectedProofTx?.id || 'N/A'} &bull; {selectedProofTx?.user?.username || 'User'} ({selectedProofTx?.user?.email || 'No email'})
            </DialogDescription>
          </DialogHeader>

          {selectedProofTx && (() => {
            const proofUrl = getProofUrl(selectedProofTx);
            const proofType = getProofType(selectedProofTx);
            const proofNotes = getProofNotes(selectedProofTx);
            const isVideo = proofType?.startsWith('video') || proofUrl?.includes('video');

            if (!proofUrl) {
              return (
                <div className="py-8 text-center text-slate-400 text-sm">
                  No payment proof uploaded for this transaction.
                </div>
              );
            }

            return (
              <>
                {/* Scrollable Middle Content */}
                <div className="flex-1 overflow-y-auto min-h-0 py-2.5 space-y-3 pr-1">
                  {/* Transaction metadata bar */}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-300 bg-slate-800/80 p-2.5 rounded-lg border border-slate-700">
                    <div className="min-w-0">
                      <span className="text-slate-400">Package:</span> <span className="font-semibold text-white truncate">{selectedProofTx.package?.name || 'Package'}</span> <span className="text-slate-400 text-[11px]">({selectedProofTx.package?.game || 'N/A'})</span>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <div>
                        <span className="text-slate-400">Amount:</span> <span className="font-mono font-semibold text-emerald-400">{selectedProofTx.piAmount || '0'} Pi</span>
                      </div>
                      <div>
                        <span className="text-slate-400">Status:</span> <span className="uppercase font-bold text-cyan-300 text-[11px]">{selectedProofTx.status || 'completed'}</span>
                      </div>
                    </div>
                  </div>

                  {proofNotes && (
                    <div className="text-xs bg-slate-800/50 p-2.5 rounded-lg border border-slate-700 text-slate-300 break-words">
                      <span className="text-slate-400 font-semibold">User Notes: </span>
                      {proofNotes}
                    </div>
                  )}

                  {/* Media Preview Container with Click-to-Fullscreen */}
                  <div 
                    onClick={() => setIsFullscreenProofOpen(true)}
                    className="group relative rounded-xl overflow-hidden border border-slate-700 bg-black/70 flex items-center justify-center p-2 max-h-[32vh] sm:max-h-[40vh] cursor-pointer hover:border-cyan-500/50 transition-colors shrink-0"
                    title="Click to view full screen"
                  >
                    {isVideo ? (
                      <video
                        src={proofUrl}
                        controls
                        autoPlay={false}
                        className="max-h-[28vh] sm:max-h-[36vh] max-w-full rounded-lg"
                        onClick={(e) => e.stopPropagation()}
                      />
                    ) : (
                      <img
                        src={proofUrl}
                        alt="Payment Proof"
                        className="max-h-[28vh] sm:max-h-[36vh] max-w-full object-contain rounded-lg group-hover:scale-[1.01] transition-transform duration-200"
                      />
                    )}
                    <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center pointer-events-none">
                      <div className="bg-slate-900/90 text-cyan-300 text-xs px-3 py-1.5 rounded-full border border-cyan-500/40 flex items-center gap-1.5 shadow-lg">
                        <Maximize2 className="w-3.5 h-3.5" />
                        <span>Click to view Full Screen</span>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Fixed Action Footer */}
                <div className="shrink-0 pt-2.5 border-t border-slate-800 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-slate-400">
                    Type: <span className="text-slate-200 font-mono uppercase">{proofType}</span>
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-8 border-cyan-500/40 text-cyan-300 hover:bg-cyan-950/60 gap-1.5 font-medium text-xs px-2.5"
                      onClick={() => setIsFullscreenProofOpen(true)}
                    >
                      <Maximize2 className="w-3.5 h-3.5" /> Open Fullscreen
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-8 border-slate-700 text-slate-300 hover:bg-slate-800 gap-1.5 text-xs px-2.5"
                      onClick={() => openProofInNewTab(proofUrl, proofType)}
                      title="Open proof in a new browser tab"
                    >
                      <ExternalLink className="w-3.5 h-3.5" /> New Tab
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      className="h-8 bg-cyan-600 hover:bg-cyan-500 text-white text-xs px-3"
                      onClick={() => {
                        setSelectedProofTx(null);
                        setIsFullscreenProofOpen(false);
                      }}
                    >
                      Done
                    </Button>
                  </div>
                </div>
              </>
            );
          })()}
        </DialogContent>
      </Dialog>

      {/* ══ FULL SCREEN PROOF LIGHTBOX VIEWER ══ */}
      {isFullscreenProofOpen && selectedProofTx && (() => {
        const proofUrl = getProofUrl(selectedProofTx);
        const proofType = getProofType(selectedProofTx);
        const isVideo = proofType?.startsWith('video') || proofUrl?.includes('video');
        if (!proofUrl) return null;

        return (
          <div 
            className="fixed inset-0 z-[200] bg-black/95 backdrop-blur-md flex flex-col select-none animate-in fade-in duration-200"
            role="dialog"
            aria-modal="true"
          >
            {/* Fullscreen Header */}
            <div className="flex items-center justify-between px-4 py-3 bg-slate-950/90 border-b border-slate-800 text-white shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="h-8 w-8 rounded-lg bg-cyan-950/80 border border-cyan-500/40 flex items-center justify-center text-cyan-300 shrink-0">
                  <FileText className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h3 className="text-sm font-bold text-white truncate">Payment Proof Verification</h3>
                    <span className="text-[10px] font-mono uppercase bg-cyan-500/20 text-cyan-300 px-1.5 py-0.5 rounded border border-cyan-500/30 shrink-0">
                      Full Screen
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 truncate">
                    Tx #{selectedProofTx.paymentId ? selectedProofTx.paymentId.slice(0, 12) : selectedProofTx.id || 'N/A'} &bull; {selectedProofTx.user?.username || 'User'} &bull; {selectedProofTx.piAmount || '0'} Pi
                  </p>
                </div>
              </div>

              {/* Toolbar */}
              <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                {!isVideo && (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setProofZoom(prev => Math.max(0.5, prev - 0.25))}
                      className="h-8 px-2 bg-slate-900 border-slate-700 text-slate-300 hover:text-white"
                      title="Zoom Out"
                    >
                      <ZoomOut className="w-3.5 h-3.5" />
                    </Button>
                    <span className="text-xs font-mono text-slate-400 w-11 text-center select-none">
                      {Math.round(proofZoom * 100)}%
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setProofZoom(prev => Math.min(3, prev + 0.25))}
                      className="h-8 px-2 bg-slate-900 border-slate-700 text-slate-300 hover:text-white"
                      title="Zoom In"
                    >
                      <ZoomIn className="w-3.5 h-3.5" />
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setProofZoom(1)}
                      className="h-8 px-2 text-xs bg-slate-900 border-slate-700 text-slate-300 hover:text-white"
                      title="Reset Zoom (100%)"
                    >
                      Reset
                    </Button>
                    <div className="h-5 w-px bg-slate-800 mx-1 hidden sm:block" />
                  </>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => downloadProof(proofUrl, selectedProofTx)}
                  className="h-8 px-2.5 text-xs bg-slate-900 border-slate-700 text-slate-300 hover:text-white gap-1.5"
                  title="Download Proof File"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Download</span>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => openProofInNewTab(proofUrl, proofType)}
                  className="h-8 px-2.5 text-xs bg-slate-900 border-slate-700 text-cyan-300 hover:text-cyan-200 gap-1.5"
                  title="Open in Browser New Tab"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">New Tab</span>
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  onClick={() => {
                    setIsFullscreenProofOpen(false);
                    setProofZoom(1);
                  }}
                  className="h-8 px-2.5 bg-red-600/80 hover:bg-red-600 text-white"
                  title="Close Fullscreen (Esc)"
                >
                  <X className="w-4 h-4" />
                </Button>
              </div>
            </div>

            {/* Media display area */}
            <div 
              className="flex-1 overflow-auto flex items-center justify-center p-4"
              onClick={(e) => {
                if (e.target === e.currentTarget) {
                  setIsFullscreenProofOpen(false);
                  setProofZoom(1);
                }
              }}
            >
              {isVideo ? (
                <video
                  src={proofUrl}
                  controls
                  autoPlay
                  className="max-h-[85vh] max-w-[95vw] rounded-xl shadow-2xl border border-slate-800 bg-black"
                />
              ) : (
                <div className="flex items-center justify-center min-h-full min-w-full overflow-auto p-2">
                  <img
                    src={proofUrl}
                    alt="Payment Proof Fullscreen"
                    style={{
                      transform: `scale(${proofZoom})`,
                      transformOrigin: 'center center',
                      transition: 'transform 0.15s ease-out',
                    }}
                    className="max-h-[85vh] max-w-[92vw] object-contain rounded-xl shadow-2xl border border-slate-800 bg-black/40"
                  />
                </div>
              )}
            </div>

            {/* Footer status bar */}
            <div className="px-4 py-2 bg-slate-950/80 border-t border-slate-800/80 text-[11px] text-slate-400 flex items-center justify-between shrink-0">
              <span>
                Format: <span className="text-slate-300 font-mono uppercase">{proofType}</span>
              </span>
              <span>Click backdrop or press <kbd className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700 text-[10px] text-slate-300 font-mono">Esc</kbd> to exit full screen</span>
            </div>
          </div>
        );
      })()}
    </AnimatedPage>
  );
}
