import FormSkeleton from "@/components/shared/skeletons/FormSkeleton";

export default function Loading() {
  return (
    <FormSkeleton
      title="Webring"
      lead="Members can join with a personal website."
      fields={2}
    />
  );
}
