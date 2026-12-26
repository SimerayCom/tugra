/** Which of the app's settings has to change. */
export const STOP_SETTINGS = ["compose", "options", "folders", "labels", "networks", "image", "source"] as const;
export type StopSetting = (typeof STOP_SETTINGS)[number];
/** Why an app could not be judged from what the hub stores. */
export const UNREAD_WHY = ["git_compose", "adopted", "variables", "error"] as const;
