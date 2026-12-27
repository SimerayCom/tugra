"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Select } from "../../../components/form";
import { useToast } from "../../../components/toast";
import { SectionCard } from "../../../components/ui";
import { useT } from "../../../i18n/provider";
import { api } from "../../../lib/api";
import { teamAllows } from "../../../lib/team-scope";
import type { TestProfileView } from "../../../lib/types";

const cell = { padding: "8px 10px" } as const;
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
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
          <thead>
            <tr style={{ textAlign: "left", color: "var(--c-tx3)" }}>
              {["profile", "profileImage", "shards"].map((h) => (
                <th key={h} style={{ ...cell, fontWeight: 600 }}>{t(`testRuns.${h}`)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {profiles.map((p) => {
              const team = teams.find((x) => x.id === p.teamId);
              const saving = save.isPending && save.variables.profile.id === p.id;
              const shards = saving ? save.variables!.shards : (p.shards ?? 1);
              return (
                <tr key={p.id} style={{ borderTop: "1px solid var(--c-bd)" }}>
                  <td style={cell}>{p.name}</td>
                  <td style={{ ...cell, color: "var(--c-tx2)", overflowWrap: "anywhere" }}><code style={{ fontSize: 12 }}>{p.image}</code></td>
                  <td style={cell}>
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
