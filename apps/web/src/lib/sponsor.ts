"use client";

import { useEffect, useState } from "react";

/** What the browser remembers about the sponsor hints. Without storage, nothing is shown: "once" could not be kept. */
export const SPONSOR_GLOW_KEY = "tugra.sponsorGlow";
export const SPONSOR_THANKS_KEY = "tugra.sponsorThanks";
export const SPONSOR_THANKS_DISMISSED = "dismissed";

const localDay = (d: Date): string => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

/** True the first time it is asked on a calendar day, unless the person prefers reduced motion. */
export function claimSponsorGlow(now: Date = new Date()): boolean {
  try {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return false;
    const today = localDay(now);
    if (localStorage.getItem(SPONSOR_GLOW_KEY) === today) return false;
    localStorage.setItem(SPONSOR_GLOW_KEY, today);
    return true;
  } catch {
    return false;
  }
}

/** Whether this finished run is the one that carries the thank-you note: the first one this browser saw, until it is dismissed. */
export function claimSponsorThanks(subject: string): boolean {
  try {
    const seen = localStorage.getItem(SPONSOR_THANKS_KEY);
    if (seen === null) localStorage.setItem(SPONSOR_THANKS_KEY, subject);
    return seen === null || seen === subject;
  } catch {
    return false;
  }
}

export function dismissSponsorThanks(): void {
  try {
    localStorage.setItem(SPONSOR_THANKS_KEY, SPONSOR_THANKS_DISMISSED);
  } catch {
    /* storage unavailable: it closes for this view only */
  }
}

/** The pill's once-a-day effect. `eligible` is true only where the pill is on screen on a Community instance. */
export function useSponsorGlow(eligible: boolean): { glow: boolean; done: () => void } {
  const [glow, setGlow] = useState(false);
  useEffect(() => {
    if (eligible && claimSponsorGlow()) setGlow(true);
  }, [eligible]);
  return { glow, done: () => setGlow(false) };
}
