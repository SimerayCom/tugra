"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Select } from "../../../components/form";
import { useToast } from "../../../components/toast";
import { SectionCard } from "../../../components/ui";
import { useT } from "../../../i18n/provider";
import { api } from "../../../lib/api";
import { teamAllows } from "../../../lib/team-scope";
import type { TestProfileView } from "../../../lib/types";

/** The hub takes no more than this. */
const MAX_SHARDS = 16;

/** The profiles of the team in view, and into how many parts a run of each is split. Everything else of a profile is set through the API. */
export function TestProfilesCard({ teamId }: { teamId: string | null }) {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const key = ["test-profiles", teamId];
  const { data: profiles = [] } = useQuery({ queryKey: key, queryFn: () => api.listTestProfiles(teamId), retry: false });
  const { data: teams = [] } = useQuery({ queryKey: ["teams"], queryFn: () => api.listTeams(), enabled: profiles.length > 0 });
  const save = useMutation({
    mutationFn: async ({ profile, shards }: { profile: TestProfileView; shards: number }) => {
      // A profile is saved as a whole: read it again, so that what someone else changed meanwhile stays.
      const now = (await api.listTestProfiles(profile.teamId)).find((p) => p.id === profile.id) ?? profile;
      const { id, teamId: _team, createdAt: _created, updatedAt: _updated, ...rest } = now;
      return api.saveTestProfile(id, { ...rest, shards });
    },
    onSuccess: (saved) => {
      qc.setQueryData<TestProfileView[]>(key, (old) => old?.map((p) => (p.id === saved.id ? saved : p)));
      toast(t("testRuns.shardsSaved"), "success");
    },
    onError: (e) => toast(e instanceof Error && e.message ? e.message : t("testRuns.shardsFailed"), "error"),
  });
  if (!profiles.length) return null;
  const options = Array.from({ length: MAX_SHARDS }, (_, i) => ({ value: String(i + 1), label: t("testRuns.shardsValue", { n: i + 1 }) }));

  return (
    <SectionCard title={t("testRuns.profilesTitle")} desc={t("testRuns.profilesDesc")} style={{ marginTop: 22 }}>
      <div className="tg-tablewrap">
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr className="text-left text-muted-foreground">
              {["profile", "profileImage", "shards"].map((h) => (
                <th key={h} className="px-2.5 py-2 font-semibold">{t(`testRuns.${h}`)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {profiles.map((p) => {
              const team = teams.find((x) => x.id === p.teamId);
              const saving = save.isPending && save.variables.profile.id === p.id;
              const shards = saving ? save.variables!.shards : (p.shards ?? 1);
              return (
                <tr key={p.id} className="border-t">
                  <td className="px-2.5 py-2">{p.name}</td>
                  <td className="px-2.5 py-2 text-(--c-tx2) [overflow-wrap:anywhere]"><code className="text-xs">{p.image}</code></td>
                  <td className="px-2.5 py-2">
                    {team && teamAllows(team, "apps:config") ? (
                      <Select value={String(shards)} disabled={save.isPending} ariaLabel={t("testRuns.shardsFor", { name: p.name })} onChange={(v) => save.mutate({ profile: p, shards: Number(v) })} options={options} style={{ width: "auto", minWidth: 120 }} />
                    ) : (
                      t("testRuns.shardsValue", { n: shards })
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </SectionCard>
  );
}
