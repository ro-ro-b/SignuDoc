"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { ArrowRight } from "lucide-react";
import styles from "./guide.module.css";

export default function CostsLink() {
  const router = useRouter();
  useEffect(() => {
    // A fragment from the old guide never reaches the server.
    function followOldBookmark() {
      if (window.location.hash === "#costs") router.replace("/workspace/costs");
    }
    followOldBookmark();
    window.addEventListener("hashchange", followOldBookmark);
    return () => window.removeEventListener("hashchange", followOldBookmark);
  }, [router]);

  return (
    <Link id="costs" className={styles.action} href="/workspace/costs">
      See signing costs <ArrowRight size={16} aria-hidden="true" />
    </Link>
  );
}
