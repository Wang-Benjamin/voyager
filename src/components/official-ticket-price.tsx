import { ExternalLink } from "lucide-react";
import {
  activityPriceSource,
  money,
  usableOfficialTicket,
  type ActivityPrice,
} from "@/lib/domain/itinerary";
import { officialPriceLabel } from "@/lib/domain/official-ticket-price";

export function OfficialTicketPrice({
  place,
  visitDate,
}: {
  place: ActivityPrice;
  visitDate?: string;
}) {
  const ticket = usableOfficialTicket(place, visitDate);
  if (!visitDate || !ticket) return null;
  const freeVisit = ticket.amount === 0 ? ticket.freeVisit : undefined;
  return (
    <div className="official-ticket-price">
      <p>
        <strong>
          {freeVisit ? (
            freeVisit === "admission" ? (
              "Free admission"
            ) : (
              "Free to view"
            )
          ) : (
            <>
              Published {officialPriceLabel(ticket.kind)}: {money(ticket.amount, ticket.currency)}{" "}
              {ticket.currency} per {ticket.kind ? "person" : "adult"}
            </>
          )}
        </strong>
      </p>
      <p className="field-hint">{ticket.evidence}</p>
      {freeVisit ? (
        <p className="field-hint">
          {freeVisit === "public-viewing"
            ? "Free viewing from public areas only. Paid entry, tours and guided visits are not included."
            : "Free admission for the visit described by this source. Paid tours, special exhibitions and optional activities may cost extra."}
        </p>
      ) : null}
      <p className="field-hint">
        Checked{" "}
        {new Intl.DateTimeFormat("en-US", {
          year: "numeric",
          month: "short",
          day: "numeric",
          timeZone: "UTC",
        }).format(new Date(ticket.checkedAt))}{" "}
        for a visit on {ticket.visitDate}.{" "}
        {freeVisit
          ? "Verify current access conditions before your visit."
          : "Verify current prices before booking."}
      </p>
      {activityPriceSource(place, visitDate) !== "official" && (
        <p className="field-hint">Budget uses the current activity price.</p>
      )}
      <a href={ticket.sourceUrl} target="_blank" rel="noopener noreferrer">
        {freeVisit
          ? "View official visit source"
          : ticket.kind
            ? "View official price source"
            : "View official ticket source"}{" "}
        <ExternalLink size={13} aria-hidden="true" />
      </a>
    </div>
  );
}
