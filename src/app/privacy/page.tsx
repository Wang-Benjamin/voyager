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
        In connected mode, itinerary generation sends travel preferences and place facts to the
        configured AI provider through OpenRouter. Account passwords, email addresses, and usernames
        are not included in generation prompts. Geoapify receives place searches. Google Maps
        receives map, place, and route requests, which may include location coordinates.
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
