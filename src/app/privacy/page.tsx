import Link from "next/link";
export const metadata = { title: "Privacy" };
export default function Page() {
  return (
    <article className="page narrow-page information-page">
      <h1>Privacy</h1>
      <p>
        Voyager stores account profiles and saved itineraries so you can reopen plans and
        collaborate. Temporary guest drafts stay in your browser tab. You can delete trips you own
        from My trips.
      </p>
      <h2>Travel services</h2>
      <p>
        In connected mode, itinerary generation sends travel preferences, including dietary and
        accessibility requests and notes, to an AI provider through OpenRouter. Missing-price
        estimates may also use venue names from traveler input or independent place sources. During
        generation, the server may send excerpts and menu prices from a venue&apos;s public website
        to extract a published price or estimate the cost of a visit. This project allows providers
        that may retain prompts and responses or use them for training under their own policies.
        Account passwords, email addresses, and usernames are not added to prompts. Recognized email
        addresses and account identifiers are removed from travel text before it is sent. Do not
        enter passwords or other secrets in trip notes.
      </p>
      <p>
        Google Maps provides city suggestions, places, current details, maps, time zones, and
        routes. These requests include search text and may include location coordinates. Geoapify
        receives searches only when Google temporarily fails to respond successfully. Google place
        names, addresses, hours, and coordinates are not sent to AI providers. Saved Google stops
        retain Place IDs; their place details are fetched again when a trip is reopened.
      </p>
      <p>The local demo uses sample data and does not contact these travel services.</p>
      <h2>Sharing</h2>
      <p>
        Invited collaborators can access a trip according to their role. Anyone holding a public
        view link can read its itinerary until the link expires or is revoked. Review the activity
        descriptions before sharing; they are part of the shared plan.
      </p>
      <h2>Provider information</h2>
      <ul>
        <li>
          <a href="https://openrouter.ai/privacy" target="_blank" rel="noopener noreferrer">
            OpenRouter privacy policy
          </a>
        </li>
        <li>
          <a
            href="https://www.geoapify.com/privacy-policy/"
            target="_blank"
            rel="noopener noreferrer"
          >
            Geoapify privacy policy
          </a>
        </li>
        <li>
          <a href="https://policies.google.com/privacy" target="_blank" rel="noopener noreferrer">
            Google privacy policy
          </a>
        </li>
      </ul>
      <p>Contact the app owner for account-data removal or questions about this deployment.</p>
      <Link href="/">Back to planning</Link>
    </article>
  );
}
