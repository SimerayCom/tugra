import type { TakeoverItemView } from "@tugra/shared";
import type { useT } from "../../i18n/provider";

/** The line that says an item is kept on the exact image Coolify runs, by a local tag Tugra gave that image (with the image's own version label when it has one). */
export function exactImageText(t: ReturnType<typeof useT>, e: NonNullable<TakeoverItemView["exactImage"]>): string {
  if (e.members && e.members.length > 0) return t("coolifyInPlace.exactImageLocalMembers", { names: e.members.join(", ") });
  return e.version ? t("coolifyInPlace.exactImageLocalVersion", { version: e.version }) : t("coolifyInPlace.exactImageLocal");
}
