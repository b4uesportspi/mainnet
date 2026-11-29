import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { useToast } from '@/hooks/use-toast';
import { apiRequest } from '@/lib/queryClient';
import { Check, X, Clock, Wallet, ArrowUpRight, Trophy, Coins } from 'lucide-react';

interface RedemptionRequest {
  id: string;
  userId: string;
  username: string;
  b4utAmount: number;
  piAmount: string;
  status: string;
  walletAddress: string;
  createdAt: string;
}

interface TournamentPrizeClaim {
  id: string;
  tournamentId: string;
  tournamentTitle: string;
  userId: string;
  username: string;
  teamId?: string;
  teamName: string;
  playerIgn: string;
  claimType: 'champion' | 'runner_up_2nd' | 'runner_up_3rd' | 'top_fragger' | string;
  rank?: string | number;
  piAmount: string;
  status: string;
  piUID?: string;
  walletAddress?: string;
  txid?: string;
  adminNotes?: string;
  createdAt: string;
}

export default function PayoutApprovals() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [activeCategory, setActiveCategory] = useState<'tournaments' | 'tokens'>('tournaments');

  const { data: tournamentClaims, isLoading: isTournamentClaimsLoading } = useQuery<TournamentPrizeClaim[]>({
    queryKey: ['/api/admin/tournament-claims'],
  });

  const { data: redemptions, isLoading: isRedemptionsLoading } = useQuery<RedemptionRequest[]>({
    queryKey: ['/api/admin/redemptions'],
  });

  const approveTournamentMutation = useMutation({
    mutationFn: async (id: string) => {
      const response = await apiRequest('POST', `/api/admin/tournament-claims/${id}/approve`, { notes: 'Approved via Admin Panel' });
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/admin/tournament-claims'] });
      toast({ title: 'Tournament Payout Approved', description: 'Prize payout approved and processed via A2U.', variant: 'default' });
    },
    onError: (error: any) => {
      toast({ title: 'Approval Failed', description: error.message || 'Could not approve tournament prize.', variant: 'destructive' });
    }
  });

  const rejectTournamentMutation = useMutation({
    mutationFn: async (id: string) => {
      const response = await apiRequest('POST', `/api/admin/tournament-claims/${id}/reject`, { notes: 'Rejected via Admin Panel' });
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/admin/tournament-claims'] });
      toast({ title: 'Tournament Prize Rejected', description: 'Claim rejected.', variant: 'default' });
    },
    onError: (error: any) => {
      toast({ title: 'Rejection Failed', description: error.message || 'Could not reject claim.', variant: 'destructive' });
    }
  });

  const approveRedemptionMutation = useMutation({
    mutationFn: async (id: string) => {
      const response = await apiRequest('POST', `/api/admin/redemptions/${id}/approve`, { notes: 'Approved via Admin Panel' });
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/admin/redemptions'] });
      toast({ title: 'Payout Approved', description: 'Request approved successfully via A2U.', variant: 'default' });
    },
    onError: (error: any) => {
      toast({ title: 'Approval Failed', description: error.message || 'Could not approve request.', variant: 'destructive' });
    }
  });

  const rejectRedemptionMutation = useMutation({
    mutationFn: async (id: string) => {
      const response = await apiRequest('POST', `/api/admin/redemptions/${id}/reject`, { notes: 'Rejected via Admin Panel' });
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/admin/redemptions'] });
      toast({ title: 'Payout Rejected', description: 'Request rejected and B4UT refunded.', variant: 'default' });
    },
    onError: (error: any) => {
      toast({ title: 'Rejection Failed', description: error.message || 'Could not reject request.', variant: 'destructive' });
    }
  });

  const getStatusBadge = (status: string) => {
    switch (status) {
      case 'approved': return <Badge className="border border-emerald-500/30 bg-emerald-500/15 text-emerald-300"><Check className="w-3 h-3 mr-1"/> Approved</Badge>;
      case 'completed': return <Badge className="border border-blue-500/30 bg-blue-500/15 text-blue-300"><Check className="w-3 h-3 mr-1"/> Paid (A2U)</Badge>;
      case 'rejected': return <Badge className="border border-red-500/30 bg-red-500/15 text-red-300"><X className="w-3 h-3 mr-1"/> Rejected</Badge>;
      case 'pending': return <Badge className="border border-amber-500/30 bg-amber-500/15 text-amber-300"><Clock className="w-3 h-3 mr-1"/> Pending</Badge>;
      default: return <Badge className="border border-slate-600 bg-slate-700 text-slate-300">{status}</Badge>;
    }
  };

  const getClaimTypeBadge = (claimType: string, rank?: string | number) => {
    switch (claimType) {
      case 'champion':
        return <Badge className="border border-amber-400/50 bg-amber-500/20 text-amber-300 font-bold">👑 1st Champion</Badge>;
      case 'runner_up_2nd':
        return <Badge className="border border-slate-300/50 bg-slate-400/20 text-slate-200 font-bold">🥈 2nd Place</Badge>;
      case 'runner_up_3rd':
        return <Badge className="border border-orange-500/50 bg-orange-500/20 text-orange-300 font-bold">🥉 3rd Place</Badge>;
      case 'top_fragger':
        return <Badge className="border border-red-500/50 bg-red-500/20 text-red-300 font-bold">🎯 Top Fragger</Badge>;
      default:
        return <Badge className="border border-cyan-500/50 bg-cyan-500/20 text-cyan-300 font-bold">Rank #{rank || '?'}</Badge>;
    }
  };

  const pendingTournamentCount = tournamentClaims?.filter((c) => c.status === 'pending').length ?? 0;
  const totalTournamentPi = (tournamentClaims ?? []).reduce((sum, c) => sum + (parseFloat(c.piAmount) || 0), 0);

  const pendingRedemptionsCount = redemptions?.filter((r) => r.status === 'pending').length ?? 0;
  const totalRedemptionsPi = (redemptions ?? []).reduce((sum, r) => sum + (parseFloat(r.piAmount) || 0), 0);

  return (
    <Card className="w-full min-w-0 max-w-full overflow-hidden border-cyan-400/20 bg-[radial-gradient(circle_at_top_left,_rgba(56,189,248,0.15),_transparent_30%),_linear-gradient(135deg,_rgba(15,23,42,0.95),_rgba(15,23,42,0.78))] text-white shadow-[0_24px_90px_-42px_rgba(56,189,248,0.35)]">
      <CardHeader className="min-w-0 gap-4 p-4 sm:p-6">
        <div className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <CardTitle className="flex min-w-0 items-center gap-2 text-base font-black text-white sm:text-lg">
              <Wallet className="h-5 w-5 shrink-0 text-cyan-300" />
              <span className="min-w-0">Payouts & Rewards</span>
            </CardTitle>
            <p className="mt-1 max-w-2xl text-xs leading-relaxed text-slate-300 sm:text-sm">
              Review tournament prizes and B4UT redemptions. Approvals send Pi through App-to-User (A2U).
            </p>
          </div>
          <div className="grid w-full min-w-0 grid-cols-2 gap-2 sm:w-64 sm:shrink-0">
            <div className="min-w-0 rounded-lg border border-cyan-300/20 bg-white/5 p-3">
              <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-cyan-200/70 sm:text-[11px] sm:tracking-[0.2em]">Pending</p>
              <p className="mt-1 text-xl font-black text-white sm:text-2xl">
                {activeCategory === 'tournaments' ? pendingTournamentCount : pendingRedemptionsCount}
              </p>
            </div>
            <div className="min-w-0 rounded-lg border border-cyan-300/20 bg-white/5 p-3">
              <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-cyan-200/70 sm:text-[11px] sm:tracking-[0.2em]">Pi Value</p>
              <p className="mt-1 text-xl font-black text-white sm:text-2xl">
                {activeCategory === 'tournaments' ? totalTournamentPi.toFixed(2) : totalRedemptionsPi.toFixed(2)}
              </p>
            </div>
          </div>
        </div>

        {/* Category Switcher Tabs */}
        <div className="mt-2 grid w-full min-w-0 grid-cols-2 gap-2 border-t border-white/10 pt-4">
          <Button
            size="sm"
            onClick={() => setActiveCategory('tournaments')}
            className={`h-auto min-h-10 w-full min-w-0 justify-center gap-1.5 whitespace-normal rounded-lg px-2 py-2 text-center text-[11px] font-bold leading-tight transition-all sm:gap-2 sm:text-xs ${
              activeCategory === 'tournaments'
                ? 'bg-amber-500 hover:bg-amber-400 text-slate-950 shadow-lg shadow-amber-500/20'
                : 'bg-slate-800/80 hover:bg-slate-800 text-slate-300 border border-white/10'
            }`}
            aria-pressed={activeCategory === 'tournaments'}
          >
            <Trophy className="h-4 w-4 shrink-0" />
            <span className="min-w-0">Tournament claims</span>
            {pendingTournamentCount > 0 && (
              <span className="shrink-0 rounded-full bg-red-600 px-1.5 py-0.5 text-[10px] font-black text-white">
                {pendingTournamentCount}
              </span>
            )}
          </Button>

          <Button
            size="sm"
            onClick={() => setActiveCategory('tokens')}
            className={`h-auto min-h-10 w-full min-w-0 justify-center gap-1.5 whitespace-normal rounded-lg px-2 py-2 text-center text-[11px] font-bold leading-tight transition-all sm:gap-2 sm:text-xs ${
              activeCategory === 'tokens'
                ? 'bg-cyan-500 hover:bg-cyan-400 text-slate-950 shadow-lg shadow-cyan-500/20'
                : 'bg-slate-800/80 hover:bg-slate-800 text-slate-300 border border-white/10'
            }`}
            aria-pressed={activeCategory === 'tokens'}
          >
            <Coins className="h-4 w-4 shrink-0" />
            <span className="min-w-0">Token redemptions</span>
            {pendingRedemptionsCount > 0 && (
              <span className="shrink-0 rounded-full bg-red-600 px-1.5 py-0.5 text-[10px] font-black text-white">
                {pendingRedemptionsCount}
              </span>
            )}
          </Button>
        </div>
      </CardHeader>

      <CardContent className="min-w-0 px-4 pb-4 sm:px-6 sm:pb-6">
        {activeCategory === 'tournaments' ? (
          isTournamentClaimsLoading ? (
            <div className="text-center py-8 text-slate-500">Loading tournament claims...</div>
          ) : !tournamentClaims || tournamentClaims.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-700 py-10 text-center text-slate-500">
              No tournament prize claims found. When Top Fragger or Top 3 squads click Claim Reward in rankings, requests appear here.
            </div>
          ) : (
            <div className="min-w-0 overflow-hidden rounded-xl border border-slate-800">
              <div className="hidden sm:block overflow-x-auto rounded-xl">
                <Table>
                  <TableHeader>
                    <TableRow className="border-slate-800 hover:bg-transparent">
                      <TableHead className="text-slate-500 text-xs">Date</TableHead>
                      <TableHead className="text-slate-500 text-xs">Player / Squad</TableHead>
                      <TableHead className="text-slate-500 text-xs">Tournament</TableHead>
                      <TableHead className="text-slate-500 text-xs">Position</TableHead>
                      <TableHead className="text-slate-500 text-xs">Prize Pi</TableHead>
                      <TableHead className="text-slate-500 text-xs">Pi UID / Wallet</TableHead>
                      <TableHead className="text-slate-500 text-xs">Status</TableHead>
                      <TableHead className="text-right text-slate-500 text-xs">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {tournamentClaims.map((claim) => (
                      <TableRow key={claim.id} className="border-slate-800 hover:bg-slate-800/40">
                        <TableCell className="text-slate-400">{new Date(claim.createdAt).toLocaleDateString()}</TableCell>
                        <TableCell>
                          <div className="font-semibold text-white">{claim.playerIgn}</div>
                          <div className="text-xs text-slate-400">{claim.teamName} ({claim.username})</div>
                        </TableCell>
                        <TableCell className="text-slate-300 text-xs max-w-[150px] truncate" title={claim.tournamentTitle}>
                          {claim.tournamentTitle}
                        </TableCell>
                        <TableCell>{getClaimTypeBadge(claim.claimType, claim.rank)}</TableCell>
                        <TableCell className="text-emerald-400 font-black">{parseFloat(claim.piAmount).toFixed(2)} Pi</TableCell>
                        <TableCell className="font-mono text-xs max-w-[140px] truncate text-slate-400" title={claim.piUID || claim.walletAddress || '—'}>
                          {claim.piUID ? `UID: ${claim.piUID}` : (claim.walletAddress || '—')}
                        </TableCell>
                        <TableCell>{getStatusBadge(claim.status)}</TableCell>
                        <TableCell className="text-right">
                          {claim.status === 'pending' && (
                            <div className="flex justify-end gap-2">
                              <Button
                                size="sm"
                                className="rounded-lg bg-emerald-600 hover:bg-emerald-500 font-bold text-xs"
                                onClick={() => approveTournamentMutation.mutate(claim.id)}
                                disabled={approveTournamentMutation.isPending || rejectTournamentMutation.isPending}
                              >
                                <ArrowUpRight className="mr-1 h-3 w-3" />
                                Approve & Pay
                              </Button>
                              <Button
                                size="sm"
                                variant="destructive"
                                className="rounded-lg font-bold text-xs"
                                onClick={() => rejectTournamentMutation.mutate(claim.id)}
                                disabled={approveTournamentMutation.isPending || rejectTournamentMutation.isPending}
                              >
                                Reject
                              </Button>
                            </div>
                          )}
                          {claim.status === 'completed' && claim.txid && (
                            <span className="text-[10px] text-cyan-400 font-mono truncate max-w-[120px] block" title={claim.txid}>
                              Tx: {claim.txid.slice(0, 10)}...
                            </span>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              {/* Mobile View */}
              <div className="min-w-0 space-y-3 p-3 sm:hidden">
                {tournamentClaims.map((claim) => (
                  <div key={claim.id} className="min-w-0 rounded-lg border border-slate-800 bg-slate-950/95 p-3 sm:p-4">
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-semibold text-white">{claim.playerIgn}</p>
                        <p className="truncate text-xs text-slate-400">{claim.teamName} • {new Date(claim.createdAt).toLocaleDateString()}</p>
                      </div>
                      <div className="shrink-0">{getStatusBadge(claim.status)}</div>
                    </div>
                    <div className="mt-3 flex min-w-0 items-center justify-between gap-2">
                      <div className="min-w-0">{getClaimTypeBadge(claim.claimType, claim.rank)}</div>
                      <div className="shrink-0 text-sm font-black text-emerald-400">{parseFloat(claim.piAmount).toFixed(2)} Pi</div>
                    </div>
                    <p className="text-xs text-slate-400 mt-2 truncate">{claim.tournamentTitle}</p>
                    <p className="text-[10px] text-slate-500 font-mono mt-0.5 truncate">
                      {claim.piUID ? `Pi UID: ${claim.piUID}` : (claim.walletAddress || '')}
                    </p>
                    {claim.status === 'pending' && (
                      <div className="mt-4 flex flex-col gap-2">
                        <Button
                          size="sm"
                          className="w-full rounded-lg bg-emerald-600 hover:bg-emerald-500 font-bold"
                          onClick={() => approveTournamentMutation.mutate(claim.id)}
                          disabled={approveTournamentMutation.isPending || rejectTournamentMutation.isPending}
                        >
                          <ArrowUpRight className="mr-1 h-3 w-3" />
                          Approve & Pay (A2U)
                        </Button>
                        <Button
                          size="sm"
                          variant="destructive"
                          className="w-full rounded-lg font-bold"
                          onClick={() => rejectTournamentMutation.mutate(claim.id)}
                          disabled={approveTournamentMutation.isPending || rejectTournamentMutation.isPending}
                        >
                          Reject
                        </Button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )
        ) : (
          isRedemptionsLoading ? (
            <div className="text-center py-8 text-slate-500">Loading B4UT redemptions...</div>
          ) : !redemptions || redemptions.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-700 py-10 text-center text-slate-500">
              No B4UT redemption requests found.
            </div>
          ) : (
            <div className="min-w-0 overflow-hidden rounded-xl border border-slate-800">
              <div className="hidden sm:block overflow-x-auto rounded-xl">
                <Table>
                  <TableHeader>
                    <TableRow className="border-slate-800 hover:bg-transparent">
                      <TableHead className="text-slate-500 text-xs">Date</TableHead>
                      <TableHead className="text-slate-500 text-xs">User</TableHead>
                      <TableHead className="text-slate-500 text-xs">B4UT Amount</TableHead>
                      <TableHead className="text-slate-500 text-xs">Pi Value</TableHead>
                      <TableHead className="text-slate-500 text-xs">Wallet Address</TableHead>
                      <TableHead className="text-slate-500 text-xs">Status</TableHead>
                      <TableHead className="text-right text-slate-500 text-xs">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {redemptions.map((req) => (
                      <TableRow key={req.id} className="border-slate-800 hover:bg-slate-800/40">
                        <TableCell className="text-slate-400">{new Date(req.createdAt).toLocaleDateString()}</TableCell>
                        <TableCell className="font-semibold text-white">{req.username}</TableCell>
                        <TableCell className="text-amber-300 font-bold">{req.b4utAmount}</TableCell>
                        <TableCell className="text-purple-300 font-bold">{parseFloat(req.piAmount).toFixed(2)} Pi</TableCell>
                        <TableCell className="font-mono text-xs max-w-[150px] truncate text-slate-400" title={req.walletAddress}>
                          {req.walletAddress}
                        </TableCell>
                        <TableCell>{getStatusBadge(req.status)}</TableCell>
                        <TableCell className="text-right">
                          {req.status === 'pending' && (
                            <div className="flex justify-end gap-2">
                              <Button 
                                size="sm" 
                                className="rounded-lg bg-emerald-600 hover:bg-emerald-500 font-bold text-xs"
                                onClick={() => approveRedemptionMutation.mutate(req.id)}
                                disabled={approveRedemptionMutation.isPending || rejectRedemptionMutation.isPending}
                              >
                                <ArrowUpRight className="mr-1 h-3 w-3" />
                                Approve
                              </Button>
                              <Button 
                                size="sm" 
                                variant="destructive"
                                className="rounded-lg font-bold text-xs"
                                onClick={() => rejectRedemptionMutation.mutate(req.id)}
                                disabled={approveRedemptionMutation.isPending || rejectRedemptionMutation.isPending}
                              >
                                Reject
                              </Button>
                            </div>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
              <div className="min-w-0 space-y-3 p-3 sm:hidden">
                {redemptions.map((req) => (
                  <div key={req.id} className="min-w-0 rounded-lg border border-slate-800 bg-slate-950/95 p-3 sm:p-4">
                    <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-white">{req.username}</p>
                        <p className="text-xs uppercase tracking-[0.18em] text-slate-400">{new Date(req.createdAt).toLocaleDateString()}</p>
                      </div>
                      <div className="flex items-center gap-2">
                        {getStatusBadge(req.status)}
                      </div>
                    </div>
                    <div className="mt-4 grid gap-2 text-sm text-slate-300">
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-400">B4UT</span>
                        <span className="font-semibold text-amber-300">{req.b4utAmount}</span>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-400">Pi Value</span>
                        <span className="font-semibold text-purple-300">{parseFloat(req.piAmount).toFixed(2)} Pi</span>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-400">Wallet</span>
                        <span className="font-mono text-xs text-slate-400 truncate max-w-[160px]" title={req.walletAddress}>{req.walletAddress}</span>
                      </div>
                    </div>
                    {req.status === 'pending' && (
                      <div className="mt-4 flex flex-col gap-2">
                        <Button 
                          size="sm" 
                          className="w-full rounded-lg bg-emerald-600 hover:bg-emerald-500 font-bold"
                          onClick={() => approveRedemptionMutation.mutate(req.id)}
                          disabled={approveRedemptionMutation.isPending || rejectRedemptionMutation.isPending}
                        >
                          <ArrowUpRight className="mr-1 h-3 w-3" />
                          Approve
                        </Button>
                        <Button 
                          size="sm" 
                          variant="destructive"
                          className="w-full rounded-lg font-bold"
                          onClick={() => rejectRedemptionMutation.mutate(req.id)}
                          disabled={approveRedemptionMutation.isPending || rejectRedemptionMutation.isPending}
                        >
                          Reject
                        </Button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )
        )}
      </CardContent>
    </Card>
  );
}
