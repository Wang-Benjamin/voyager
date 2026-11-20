import Link from "next/link";
export default function NotFound() {
  return (
    <div className="page narrow-page">
      <h1>This stop isn’t on the map</h1>
      <p>The page may have moved or the link may be incomplete.</p>
      <Link href="/" className="button button-primary">
        Plan a trip
      </Link>
    </div>
  );
}
