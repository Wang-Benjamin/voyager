"use client";
import { ErrorNotice, Button } from "@/components/ui";
export default function ErrorPage({ reset }: { reset: () => void }) {
  return (
    <div className="page narrow-page">
      <h1>Let’s get you back on track</h1>
      <ErrorNotice message="This page couldn't load. Your saved trips are still available." />
      <Button onClick={reset}>Try again</Button>
    </div>
  );
}
