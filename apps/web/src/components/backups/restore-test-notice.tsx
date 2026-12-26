"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { useT } from "../../i18n/provider";
import { formatDateTime } from "../../lib/format-time";
import type { TeamRestoreTests } from "../../lib/restore-tests";
import { scopeByTeam } from "../../lib/team-scope";
import { NoteBox } from "../status-parts";
import { useTeamScope } from "../team-scope";
import { Btn, LinkBtn } from "../ui";

export const RESTORE_TESTS_PATH = "/databases/backup-health/restore-tests";

export function useRestoreTests() {
  return useQuery({ queryKey: ["restoreTests"], queryFn: () => api.listRestoreTests(), staleTime: 60_000 });
}

/** One notice per team that existed before restore tests could be on by default. "Turn on" is the primary button only where nothing else is (`primary`). */
export function RestoreTestNotice({ primary = false }: { primary?: boolean }) {
  const { teamId } = useTeamScope();
  const { data } = useRestoreTests();
  const [turnedOn, setTurnedOn] = useState<string[]>([]);
  const teams = scopeByTeam(data ?? [], teamId).filter((t) => t.notice || turnedOn.includes(t.teamId));
  if (!teams.length) return null;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: 16 }}>
      {teams.map((team) => (
        <TeamNotice key={team.teamId} team={team} named={(data?.length ?? 0) > 1} primary={primary} on={turnedOn.includes(team.teamId)} onTurnedOn={() => setTurnedOn((v) => [...v, team.teamId])} onClosed={() => setTurnedOn((v) => v.filter((x) => x !== team.teamId))} />
      ))}
    </div>
  );
}

function TeamNotice({ team, named, primary, on, onTurnedOn, onClosed }: { team: TeamRestoreTests; named: boolean; primary: boolean; on: boolean; onTurnedOn: () => void; onClosed: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: ["restoreTests"] });
  const turnOn = useMutation({ mutationFn: () => api.setTeamRestoreTests({ teamId: team.teamId, enabled: true }), onSuccess: () => { onTurnedOn(); return refresh(); } });
  const dismiss = useMutation({ mutationFn: () => api.dismissRestoreTestNotice(team.teamId), onSuccess: refresh });
  return (
    <NoteBox title={named ? team.teamName : undefined}>
      {on ? (team.nextRun ? t("restoreTests.noticeOn", { when: formatDateTime(team.nextRun) }) : t("restoreTests.noticeOnNoRun")) : t("restoreTests.noticeOff")}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 10 }}>
        {!on && <Btn variant={primary ? "primary" : "ghost"} loading={turnOn.isPending} onClick={() => turnOn.mutate()}>{t("restoreTests.turnOn")}</Btn>}
        <LinkBtn variant="ghost" href={RESTORE_TESTS_PATH}>{t("restoreTests.review")}</LinkBtn>
        <Btn variant="ghost" loading={dismiss.isPending} onClick={() => (on ? onClosed() : dismiss.mutate())}>{t("restoreTests.dismiss")}</Btn>
      </div>
    </NoteBox>
  );
}
