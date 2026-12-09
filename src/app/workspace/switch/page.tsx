"use client";

import { useEffect } from "react";

export default function SwitchWorkspacePage() {
  useEffect(() => {
    // The document is now on the destination host. Its existing Strict cookie
    // accompanies this same-site navigation to the normal workspace guard.
    window.location.replace("/workspace");
  }, []);

  return (
    <main className="page-width flex min-h-screen items-center justify-center">
      <div className="space-y-3 text-center">
        <p role="status">Opening your workspace…</p>
        <a className="btn-quiet" href="/workspace">Continue to workspace</a>
      </div>
    </main>
  );
}
