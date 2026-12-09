"use client";

import { AppWindow, Check, ChevronDown, LayoutGrid } from "lucide-react";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/cn";

import { ProductMark } from "./product-brand";
import { productContent, type ProductDestination } from "./product-content";

export function WorkspaceAppSwitcher({
  apps,
  compactOnSmallScreens = false,
  showDirectory = false,
}: {
  apps: ProductDestination[];
  compactOnSmallScreens?: boolean;
  showDirectory?: boolean;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={cn(
            "btn-quiet min-h-11 shrink-0",
            compactOnSmallScreens && "max-[480px]:min-w-11 max-[480px]:px-2",
          )}
        >
          <AppWindow
            aria-hidden="true"
            className={cn(
              "size-4",
              compactOnSmallScreens && "min-[370px]:max-[480px]:hidden",
            )}
          />
          {compactOnSmallScreens ? (
            <span className="max-[370px]:sr-only">All apps</span>
          ) : (
            "All apps"
          )}
          <ChevronDown
            aria-hidden="true"
            className={cn(
              "size-3.5",
              compactOnSmallScreens && "max-[370px]:hidden",
            )}
          />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        collisionPadding={8}
        className="w-60 max-w-[calc(100vw-1rem)]"
      >
        {showDirectory && (
          <>
            <DropdownMenuItem asChild>
              <a href="/apps" className="min-h-11">
                <LayoutGrid aria-hidden="true" className="size-4" />
                App directory
              </a>
            </DropdownMenuItem>
            {apps.length > 0 && <DropdownMenuSeparator />}
          </>
        )}
        {apps.map(({ app, href, current }) => (
          <DropdownMenuItem
            key={app}
            asChild
            textValue={productContent[app].name}
          >
            <a
              href={href}
              aria-current={current ? "true" : undefined}
              className="min-h-11"
            >
              <ProductMark
                app={app}
                className="size-7 rounded-lg [&_svg]:size-4"
              />
              {productContent[app].name}
              {current && (
                <span className="ml-auto inline-flex items-center gap-1 text-xs text-(--secondary)">
                  <Check aria-hidden="true" className="size-3.5" />
                  Current
                </span>
              )}
            </a>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
