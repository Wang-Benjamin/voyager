import { Suspense } from "react";
import { Home } from "@/components/home";
export default function Page() {
  return (
    <Suspense fallback={<div className="page page-loading">Opening your planner…</div>}>
      <Home />
    </Suspense>
  );
}
