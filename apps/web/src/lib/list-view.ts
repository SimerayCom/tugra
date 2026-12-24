// How a list page is shown, rows or cards: a per-browser convenience, so it lives in localStorage and anything unreadable is the default.
export type ListView = "rows" | "cards";

const key = (page: string) => `tugra.listView.${page}`;

export function readListView(page: string): ListView {
  try {
    return localStorage.getItem(key(page)) === "cards" ? "cards" : "rows";
  } catch {
    return "rows";
  }
}

export function saveListView(page: string, view: ListView): void {
  try {
    localStorage.setItem(key(page), view);
  } catch {
    // storage unavailable: the choice lasts until the page is left
  }
}
