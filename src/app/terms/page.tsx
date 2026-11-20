import Link from "next/link";
export const metadata = { title: "Service terms" };
export default function Page() {
  return (
    <article className="page narrow-page information-page">
      <h1>Service terms</h1>
      <p>
        Voyager helps you prepare and organize travel itineraries. Suggestions, costs, travel times,
        and opening hours may be incomplete or out of date. Confirm important details directly with
        venues and transport providers before traveling.
      </p>
      <p>
        Voyager does not make bookings or process travel payments. You control which suggestions to
        keep and who can access plans you own.
      </p>
      <h2>Google Maps</h2>
      <p>
        This application includes Google Maps features and content in connected mode. Use of those
        features is subject to the{" "}
        <a
          href="https://maps.google.com/help/terms_maps/"
          target="_blank"
          rel="noopener noreferrer"
        >
          Google Maps/Google Earth Additional Terms of Service
        </a>{" "}
        and the{" "}
        <a href="https://policies.google.com/privacy" target="_blank" rel="noopener noreferrer">
          Google Privacy Policy
        </a>
        .
      </p>
      <p>
        Google Maps ratings and reviews are attributed to their providers and authors. Place-source
        links identify additional information used in the itinerary.
      </p>
      <Link href="/">Back to planning</Link>
    </article>
  );
}
