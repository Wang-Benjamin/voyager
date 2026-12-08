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
  return (
    <div className="official-ticket-price">
      <p>
        <strong>
          Published {officialPriceLabel(ticket.kind)}: {money(ticket.amount, ticket.currency)}{" "}
          {ticket.currency} per {ticket.kind ? "person" : "adult"}
        </strong>
      </p>
      <p className="field-hint">{ticket.evidence}</p>
      <p className="field-hint">
        Checked{" "}
        {new Intl.DateTimeFormat("en-US", {
          year: "numeric",
          month: "short",
          day: "numeric",
          timeZone: "UTC",
        }).format(new Date(ticket.checkedAt))}{" "}
        for a visit on {ticket.visitDate}. Verify current prices before booking.
      </p>
      {activityPriceSource(place, visitDate) !== "official" && (
        <p className="field-hint">Budget uses the current activity price.</p>
      )}
      <a href={ticket.sourceUrl} target="_blank" rel="noopener noreferrer">
        {ticket.kind ? "View official price source" : "View official ticket source"}{" "}
        <ExternalLink size={13} aria-hidden="true" />
      </a>
    </div>
  );
}
