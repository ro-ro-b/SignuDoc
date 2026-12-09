"use client";

import type { ComponentProps } from "react";

/**
 * A select that applies its form as soon as it changes. Without JavaScript
 * it is an ordinary select, and the form's own button applies it.
 */
export function AutoSubmitSelect({
  onChange,
  ...props
}: ComponentProps<"select">) {
  return (
    <select
      {...props}
      onChange={(event) => {
        onChange?.(event);
        event.currentTarget.form?.requestSubmit();
      }}
    />
  );
}
