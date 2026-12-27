import type { InputHTMLAttributes, Ref, SelectHTMLAttributes } from "react";
import { cn } from "@/lib/cn";

/*
 * The browser's own check box, radio button and select in the panel's look (`.tg-check`, `.tg-select` in globals.css). They stay
 * native on purpose: labels, forms, the keyboard, a phone's own picker and `indeterminate` work as the browser does them.
 */

type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type"> & { ref?: Ref<HTMLInputElement> };

export function CheckInput({ className, ...props }: InputProps) {
  return <input {...props} type="checkbox" className={cn("tg-check", className)} />;
}

export function RadioInput({ className, ...props }: InputProps) {
  return <input {...props} type="radio" className={cn("tg-check", className)} />;
}

export function NativeSelect({ className, ...props }: SelectHTMLAttributes<HTMLSelectElement> & { ref?: Ref<HTMLSelectElement> }) {
  return <select {...props} className={cn("tg-select", className)} />;
}
