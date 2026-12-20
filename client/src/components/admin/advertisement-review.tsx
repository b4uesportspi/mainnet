import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import type { Advertisement } from "@/lib/advertisements";
import AdvertisementVideo from "@/components/advertisement-video";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { Check, Clock3, Eye, Heart, Megaphone, X } from "lucide-react";
import { FaFacebookF, FaInstagram, FaTiktok, FaYoutube } from "react-icons/fa6";

interface ReviewAdvertisement extends Advertisement {
  userId: string;
  paymentId: string;
  email: string;
}

const platformIcons = {
  youtube: FaYoutube,
  facebook: FaFacebookF,
  tiktok: FaTiktok,
  instagram: FaInstagram,
};

export default function AdvertisementReview() {
  const [rejectionNotes, setRejectionNotes] = useState<Record<string, string>>({});
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data: advertisements = [], isLoading, isError } = useQuery<ReviewAdvertisement[]>({
    queryKey: ["/api/admin/advertisements"],
    queryFn: async () => {
      const response = await apiRequest("GET", "/api/admin/advertisements");
      return response.json();
    },
  });

  const reviewMutation = useMutation({
    mutationFn: async ({ id, status, moderationNote }: { id: string; status: "approved" | "rejected"; moderationNote?: string }) => {
      const response = await apiRequest("PATCH", `/api/admin/advertisements/${id}`, { status, moderationNote });
      return response.json();
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/advertisements"] });
      queryClient.invalidateQueries({ queryKey: ["/api/advertisements"] });
      toast({
        title: variables.status === "approved" ? "Promotion approved" : "Promotion rejected",
        description: variables.status === "approved" ? "The video is now visible in the community feed." : "The creator can see your review reason.",
      });
    },
    onError: (error) => toast({
      title: "Review update failed",
      description: error instanceof Error ? error.message : "Please try again.",
      variant: "destructive",
    }),
  });

  return (
    <section className="space-y-5" data-testid="advertisement-review">
      <header className="rounded-3xl border border-cyan-300/15 bg-gradient-to-br from-cyan-400/[0.07] via-slate-900 to-slate-950 p-5 sm:p-6">
        <div className="flex items-start gap-4">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border border-cyan-300/20 bg-cyan-400/10 text-cyan-200">
            <Megaphone className="h-5 w-5" />
          </div>
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.2em] text-cyan-200/80">Content moderation</p>
            <h2 className="mt-1 text-xl font-bold text-white">Advertisement review</h2>
            <p className="mt-1 text-sm text-slate-400">Review paid community video submissions before they appear publicly.</p>
          </div>
          <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-full border border-amber-300/20 bg-amber-400/10 px-2.5 py-1 text-xs font-semibold text-amber-100">
            <Clock3 className="h-3.5 w-3.5" />{advertisements.length} pending
          </span>
        </div>
      </header>

      {isError ? (
        <div className="rounded-2xl border border-rose-300/15 bg-rose-400/[0.05] p-5 text-sm text-rose-200">Could not load advertisements for review.</div>
      ) : isLoading ? (
        <div className="rounded-2xl border border-white/10 bg-slate-900/70 p-5 text-sm text-slate-400">Loading review queue…</div>
      ) : advertisements.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-white/10 bg-slate-900/40 px-5 py-12 text-center">
          <Check className="mx-auto h-8 w-8 text-emerald-300" />
          <h3 className="mt-3 font-semibold text-white">Queue is clear</h3>
          <p className="mt-1 text-sm text-slate-400">There are no paid video promotions waiting for review.</p>
        </div>
      ) : (
        <div className="grid gap-5 xl:grid-cols-2">
          {advertisements.map((advertisement) => (
            <article key={advertisement.id} className="overflow-hidden rounded-2xl border border-white/10 bg-slate-900/80">
              <AdvertisementVideo
                platform={advertisement.platform}
                videoUrl={advertisement.videoUrl}
                title={advertisement.title}
              />
              <div className="space-y-4 p-4 sm:p-5">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-cyan-300/15 bg-cyan-400/[0.08] px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wide text-cyan-100">
                      {(() => {
                        const PlatformIcon = platformIcons[advertisement.platform];
                        return <PlatformIcon aria-hidden="true" />;
                      })()}
                      {advertisement.platform}
                    </span>
                    <span className="text-xs text-slate-500">{new Date(advertisement.createdAt).toLocaleString()}</span>
                  </div>
                  <h3 className="mt-2 text-lg font-semibold text-white">{advertisement.title}</h3>
                  {advertisement.description && <p className="mt-1 text-sm leading-relaxed text-slate-400">{advertisement.description}</p>}
                  <p className="mt-2 text-xs text-slate-500">Submitted by {advertisement.username} · {advertisement.email}</p>
                  <p className="mt-1 text-xs text-slate-400">{advertisement.socialUsername}</p>
                  <p className="mt-1 truncate text-[11px] text-slate-500" title={advertisement.profileUrl}>{advertisement.profileUrl}</p>
                  <p className="mt-1 truncate font-mono text-[11px] text-slate-600">Payment {advertisement.paymentId}</p>
                </div>
                <div className="flex items-center gap-4 border-t border-white/[0.07] pt-3 text-xs text-slate-400">
                  <span className="inline-flex items-center gap-1.5"><Eye className="h-3.5 w-3.5" />{advertisement.viewCount} views</span>
                  <span className="inline-flex items-center gap-1.5"><Heart className="h-3.5 w-3.5" />{advertisement.likeCount} likes</span>
                </div>
                <div className="space-y-3">
                  <Input
                    value={rejectionNotes[advertisement.id] || ""}
                    onChange={(event) => setRejectionNotes((current) => ({ ...current, [advertisement.id]: event.target.value }))}
                    maxLength={300}
                    placeholder="Reason required if rejecting"
                    aria-label={`Review note for ${advertisement.title}`}
                    className="h-10 rounded-xl border-white/10 bg-slate-950/70 text-sm text-white placeholder:text-slate-500"
                  />
                  <div className="grid grid-cols-2 gap-3">
                    <Button
                      type="button"
                      onClick={() => reviewMutation.mutate({ id: advertisement.id, status: "approved" })}
                      disabled={reviewMutation.isPending}
                      className="h-10 rounded-xl bg-emerald-300 font-semibold text-slate-950 hover:bg-emerald-200"
                    >
                      <Check className="mr-2 h-4 w-4" />Approve
                    </Button>
                    <Button
                      type="button"
                      onClick={() => reviewMutation.mutate({
                        id: advertisement.id,
                        status: "rejected",
                        moderationNote: rejectionNotes[advertisement.id]?.trim(),
                      })}
                      disabled={reviewMutation.isPending || !rejectionNotes[advertisement.id]?.trim()}
                      variant="outline"
                      className="h-10 rounded-xl border-rose-300/20 bg-rose-400/[0.04] font-semibold text-rose-100 hover:bg-rose-400/10"
                    >
                      <X className="mr-2 h-4 w-4" />Reject
                    </Button>
                  </div>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
