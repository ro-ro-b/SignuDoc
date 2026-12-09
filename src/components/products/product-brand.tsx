import { AppWindow, Bot, FileBadge2, FileSignature } from "lucide-react";
import Link from "next/link";

import { Brand } from "@/components/layout/brand";
import { cn } from "@/lib/cn";
import { signuDocNetworkName, type SignuDocApp } from "@/lib/signudoc-app";

import { productContent, productTitle } from "./product-content";

const marks = {
  issuance: {
    Icon: FileBadge2,
    color: "bg-[#e3f4ef] text-[#13564b]",
  },
  agreements: {
    Icon: FileSignature,
    color: "bg-[#f1eaff] text-[#58368a]",
  },
  agents: {
    Icon: Bot,
    color: "bg-[#e6effe] text-[#2c4f89]",
  },
};

export function ProductMark({
  app,
  className,
}: {
  app: SignuDocApp;
  className?: string;
}) {
  const { Icon, color } = marks[app];
  return (
    <span
      aria-hidden="true"
      className={cn(
        "grid size-10 shrink-0 place-items-center rounded-xl",
        color,
        className,
      )}
    >
      <Icon className="size-5" />
    </span>
  );
}

export function ProductBrand({
  app,
  href = "/",
  mainnet,
}: {
  app: SignuDocApp | null;
  href?: string;
  mainnet: boolean;
}) {
  const network = signuDocNetworkName(mainnet);

  if (!app) {
    return (
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Brand href={href} />
        {mainnet && (
          <span className="text-xs font-semibold text-(--secondary)">
            {network}
          </span>
        )}
      </div>
    );
  }

  return (
    <Link
      aria-label={`${productTitle(app)} · ${network}`}
      className="inline-flex min-w-0 items-center gap-2.5 text-(--fg)"
      href={href}
    >
      <ProductMark app={app} />
      <span className="min-w-0 leading-tight">
        <span className="block text-xs font-semibold text-(--secondary)">
          SignuDoc · {network}
        </span>
        <span className="block break-words text-sm font-extrabold sm:text-base">
          {productContent[app].name}
        </span>
      </span>
    </Link>
  );
}

export function ProductsLink() {
  return (
    <Link className="btn-quiet shrink-0" href="/apps">
      <AppWindow aria-hidden="true" className="size-4" /> All apps
    </Link>
  );
}
