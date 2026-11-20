import { SavedTrip } from "@/components/saved-trip";
export const metadata = { title: "Your trip" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <SavedTrip id={id} />;
}
