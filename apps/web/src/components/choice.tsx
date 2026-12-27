"use client";

import type { ComponentProps } from "react";
import { cn } from "@/lib/cn";
import { Button } from "@/components/shadcn/button";

type ButtonProps = ComponentProps<typeof Button>;

/** A small round filter or tag that is on or off (`aria-pressed`). */
export function Chip({ on, className, ...props }: Omit<ButtonProps, "variant" | "size"> & { on: boolean }) {
  return (
    <Button
      variant={on ? "default" : "outline"}
      size="xs"
      aria-pressed={on}
      className={cn("h-auto min-h-7 cursor-pointer rounded-full px-2.5 whitespace-normal pointer-coarse:rounded-xl", !on && "bg-(--c-el) text-muted-foreground dark:bg-(--c-el)", className)}
      {...props}
    />
  );
}

/** A button that is a whole card: an icon, a title and a line under it. The content brings its own layout, `on` marks the chosen one. */
export function Tile({ on, className, ...props }: Omit<ButtonProps, "variant" | "size"> & { on?: boolean }) {
  return (
    <Button
      variant="outline"
      size="lg"
      data-on={on ? "" : undefined}
      className={cn(
        "relative h-auto w-full min-w-0 shrink cursor-pointer justify-start gap-3 rounded-xl bg-card p-3 text-left font-normal whitespace-normal dark:bg-card",
        on && "border-(--c-a) ring-1 ring-(--c-a)",
        className,
      )}
      {...props}
    />
  );
}

/** A text action inside a sentence, a row or a heading ("Change", "Show all"). */
export function TextBtn({ className, ...props }: Omit<ButtonProps, "variant" | "size">) {
  return <Button variant="link" size="sm" className={cn("h-auto cursor-pointer p-0 text-(--c-lapis) whitespace-normal", className)} {...props} />;
}
