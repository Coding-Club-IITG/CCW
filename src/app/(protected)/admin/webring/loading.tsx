import CardGridSkeleton from "@/components/shared/skeletons/CardGridSkeleton";

export default function Loading() {
  return (
    <CardGridSkeleton
      title="Webring requests"
      lead="Open each homepage and verify the required links before approval."
    />
  );
}
